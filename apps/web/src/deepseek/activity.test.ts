import { access, mkdtemp, mkdir, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { acquireDataDirLease, type DataDirLease } from "@ar/cli";
import { allocateAvailableLeaseFixture } from "./test-support/lease-fixture.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFailed, vi } from "vitest";
import { createHarness } from "@ar/harness";
import { createRuntimeRpc } from "@ar/gateway";
import { ScriptedModelProvider } from "@ar/model";
import type { AskUserRequest, ModelEvent, ModelProvider, Session, SessionId, Turn } from "@ar/contracts";
import { createHostTools } from "./host-tools.js";
import { createSessionService, type SessionHost } from "./session.js";
import { createActivityService, type ActivityHost } from "./activity.js";
import { projectSessionHistory } from "./projections.js";
import { createOwnerManager } from "./owners.js";
import { createDeepseekComposition } from "./composition.js";

const cleanup: Array<() => Promise<void>> = [];
it("configured durable tasks remain unavailable when their host executor is missing", async () => {
  const stack = await setup(); await stack.create({ every_seconds: 60 });
  expect(await stack.activity.sessionActivity(stack.id, stack.signal)).toMatchObject({ activeSchedules: 1 });
  const bytes = await readFile(stack.path), execute = stack.host.executeHostTool;
  stack.host.executeHostTool = undefined;
  const observed = await Promise.allSettled([
    stack.activity.sessionActivity(stack.id, stack.signal),
    stack.activity.stopSessionActivity(stack.id, stack.signal),
    stack.activity.start(),
  ]);
  stack.host.executeHostTool = execute;
  expect(await readFile(stack.path)).toEqual(bytes);
  expect(await stack.activity.sessionActivity(stack.id, stack.signal)).toMatchObject({ activeSchedules: 1 });
  for (const result of observed) expect(result).toMatchObject({ status: "rejected", reason: { code: "schedule/unavailable" } });
});
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); vi.unstubAllEnvs(); });
async function setup(options: { provider?: ModelProvider; clock?: "real"; denyModelEdits?: boolean; admitTaskPath?: boolean; dataStore?: "jsonl" | "sqlite" } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "dsh-activity-real-"))); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, "project"); const dataDir = join(directory, "state"); await mkdir(cwd); await mkdir(dataDir);
  const clock = { value: Date.parse("2026-10-11T00:00:00.000Z") };
  const now = options.clock === "real" ? Date.now : () => clock.value;
  const provider = options.provider ?? new ScriptedModelProvider([ScriptedModelProvider.text("真实执行 completed")]);
  const path = join(dataDir, "deepseek", "schedules.json");
  const harnessOptions = { cwd, dataDir, profile: "interactive" as const, modelProvider: provider, dataStore: options.dataStore ?? "jsonl" as const,
    model: { providerId: provider.id, modelId: "scripted-model" }, sandboxPolicy: { filesystem: { mode: "workspace-write" as const, allowedPaths: options.admitTaskPath === false ? [cwd] : [cwd, path] }, network: { mode: "deny" as const }, process: {} } };
  const harness = await createHarness(harnessOptions);
  cleanup.push(() => harness.close());
  const tools = createHostTools(harness, cwd, dataDir);
  const rpc = createRuntimeRpc(harness.runtime, { sessions: harness.sessions, sessionService: harness.sessionService, events: harness.events, approvalStore: harness.approvalStore });
  const sessionHost: SessionHost = { harness, rpc, cwd, dataDir, pollDelayMs: 10, ...tools };
  const sessions = createSessionService(sessionHost); cleanup.push(() => sessions.close()); const signal = new AbortController().signal;
  const submissions: Array<{ requestId: string; messageId: string }> = [];
  const publications: Array<{ topic: string; args: readonly unknown[] }> = [];
  const host: ActivityHost = { ...sessionHost, now,
    pluginEntries: [{ id: "@deepseek-ai/dsh-client-ui-schedule" }],
    publish(topic, args) { publications.push({ topic, args }); sessions.publish(topic, args); },
    submitPrompt: async (request, lifetime) => {
      await sessions.call("session/prompt", { request }, lifetime);
      const messageId = (await sessions.metadata.read(request.sessionId)).requests[request.requestId]?.promptId;
      if (messageId === undefined) throw new Error("Actual inbox receipt is missing");
      submissions.push({ requestId: request.requestId, messageId }); return { messageId };
    },
  };
  const activity = createActivityService(host); cleanup.push(() => activity.close());
  for (const definition of activity.modelTools) harness.registry.register(definition);
  for (const agent of harness.agents) {
    if (agent.tools.allow !== undefined) agent.tools.allow = [...agent.tools.allow, ...activity.modelTools.map(tool => tool.name)];
    if (options.denyModelEdits) agent.permissions = { rules: [{ action: "read", resource: "file", effect: "allow" }, { action: "edit", resource: "file", effect: "deny" }] };
  }
  const created = await sessions.call("session/create", { request: {} }, signal) as { sessionId: SessionId };
  const command = (line: string) => activity.call("commands/execute", { agentId: created.sessionId, line, submittedAttachments: [] }, signal);
  const create = async (timing: Record<string, unknown> = { after_seconds: 1 }) => {
    const reply = await command(`/schedule ${JSON.stringify({ title: "真实 reminder", prompt: "run coding followup", ...timing })}`) as { commandId: string; result: { kind: string; text: string } };
    expect(reply.result.kind).toBe("success"); return JSON.parse(reply.result.text) as { id: string; kind: string; title: string; prompt: string; scheduledAt: string };
  };
  const call = (endpoint: string, request: Record<string, unknown>) => activity.call(endpoint, { request }, signal);
  return { directory, cwd, dataDir, path, clock, harnessOptions, harness, tools, host, sessions, activity, signal, id: created.sessionId, command, create, call, submissions, publications };
}
async function eventually<T>(read: () => Promise<T>, accepts: (value: T) => boolean, attempts = 400): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < attempts; i++) { last = await read(); if (accepts(last)) return last; await new Promise(done => setTimeout(done, 5)); }
  throw new Error(`Actual activity owner did not settle: ${JSON.stringify(last)}`);
}

it("presents Harness Agent component metadata while retaining actual module identities", async () => {
  const stack = await setup();
  stack.host.pluginEntries = [{ id: "@deepseek-ai/dsh-client-ui-brand-official", description: "Official DeepSeek Harness brand occupants" }];
  const entries = await stack.activity.call("pluginManager/listPlugins", {}, stack.signal);
  expect(entries).toMatchObject([{ moduleName: "@deepseek-ai/dsh-client-ui-brand-official", meta: {
    title: "Harness Agent · ui brand official", description: "Official Harness Agent brand occupants",
  } }]);
  expect(JSON.stringify(entries)).not.toContain("DeepSeek Harness");
});

it("the real wall-clock timer durably admits one reminder and the actual actor executes it", async () => {
  const stack = await setup({ clock: "real" }); const task = await stack.create();
  const cursor = stack.publications.length, started = performance.now();
  const dispatchPublished = () => stack.publications.slice(cursor).some(event => event.topic === "schedule/changed");
  let statuses: string[] = [];
  onTestFailed(() => console.error("Error: activity-timer", JSON.stringify({
    elapsedMs: Math.round(performance.now() - started), submissions: stack.submissions.length, published: dispatchPublished(), statuses,
  })));
  await stack.activity.start();
  // The one-second timer consumes much of a 400 × 5 ms polling window. After
  // admission the actor and the schedule receipt commit can finish in either
  // order. Observe both under one deadline; never call drive() to assist.
  const turn = await vi.waitUntil(async () => {
    const turns = await stack.harness.store.listTurns(stack.id);
    statuses = turns.slice(0, 4).map(item => item.status);
    if (turns.length > 1 || statuses.some(status => status !== "running" && status !== "completed")) {
      throw new Error(`Unexpected reminder turns: ${statuses.join(", ")}`);
    }
    if (!dispatchPublished()) return;
    expect(stack.submissions.length).toBe(1);
    return turns[0]?.status === "completed" ? turns[0] : undefined;
  }, { timeout: 10_000, interval: 50 });
  expect(turn.input.text).toBe("run coding followup");
  const catalog = await stack.activity.call("schedule/catalog", {}, stack.signal) as Array<{ id: string; status: string; lastDelivery: { messageId: string } }>;
  expect(catalog).toMatchObject([{ id: task.id, status: "inactive" }]);
  const inbox = await stack.harness.inbox.listAll(stack.id);
  expect(inbox).toHaveLength(1); expect(catalog[0]!.lastDelivery.messageId).toBe(inbox[0]!.id);
  expect(inbox[0]!.admittedAt).toBeGreaterThanOrEqual(Date.parse(task.scheduledAt));
  expect(inbox[0]!.promotedTurnId).toBe(turn.id);
  expect((await stack.harness.store.listMessages(stack.id)).filter(message => message.role === "assistant").map(message => message.content)).toContain("真实执行 completed");
  const disk = JSON.parse(await readFile(stack.path, "utf8")) as { tasks: Record<string, { claim?: unknown; deliveries: unknown[] }> };
  expect(disk.tasks[task.id]!.claim).toBeUndefined(); expect(disk.tasks[task.id]!.deliveries).toHaveLength(1);
});

it("concurrent drives share their durable claim and never enqueue a duplicate model turn", async () => {
  const stack = await setup(); const task = await stack.create(); stack.clock.value += 1001;
  await Promise.all([stack.activity.drive(), stack.activity.drive(), stack.activity.drive()]);
  await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "completed");
  expect(stack.submissions).toHaveLength(1); expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1);
  const history = await stack.call("schedule/history", { sessionId: stack.id, id: task.id, limit: 20 }) as { records: Array<{ messageId: string; prompt: string }> };
  expect(history.records).toMatchObject([{ messageId: stack.submissions[0]!.messageId, prompt: "run coding followup" }]);
  const restarted = createActivityService(stack.host); cleanup.push(() => restarted.close()); await restarted.drive();
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1); expect(stack.submissions).toHaveLength(1);
});

it("shutdown after durable inbox admission but before task receipt recovers only the same admission identity", async () => {
  const stack = await setup(); const task = await stack.create(); stack.clock.value += 1001;
  const original = stack.host.executeHostTool!; let holdReceipt = true; let arrived!: () => void;
  const atReceipt = new Promise<void>(done => { arrived = done; });
  stack.host.executeHostTool = async (owner, definition, args, signal) => {
    if (holdReceipt && stack.submissions.length > 0 && definition.name === "web_activity_metadata" && definition.risk !== "readonly") {
      arrived(); await new Promise<void>((_resolve, reject) => {
        const aborted = () => reject(new Error("Simulated process exit before receipt write"));
        if (signal.aborted) aborted(); else signal.addEventListener("abort", aborted, { once: true });
      });
    }
    return original(owner, definition, args, signal);
  };
  const drive = stack.activity.drive(); await atReceipt; await stack.activity.close(); await drive;
  const interrupted = JSON.parse(await readFile(stack.path, "utf8")) as { tasks: Record<string, { claim: { requestId: string }; deliveries: unknown[]; status: string }> };
  expect(interrupted.tasks[task.id]!.status).toBe("active"); expect(interrupted.tasks[task.id]!.deliveries).toEqual([]);
  expect(interrupted.tasks[task.id]!.claim.requestId).toBe(stack.submissions[0]!.requestId);
  holdReceipt = false; const restarted = createActivityService(stack.host); cleanup.push(() => restarted.close()); await restarted.drive();
  await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "completed");
  expect(stack.submissions).toHaveLength(2); expect(new Set(stack.submissions.map(item => item.requestId)).size).toBe(1);
  expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1); expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
  expect(await restarted.call("schedule/catalog", {}, stack.signal)).toMatchObject([{ id: task.id, status: "inactive" }]);
});

it.each(["jsonl", "sqlite"] as const)("stopping a recovered dispatch cannot discard its prior durable admission (%s)", async dataStore => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("Actual reminder completed")]);
  const stack = await setup({ dataStore, provider }); const task = await stack.create(); stack.clock.value += 1001;
  const original = stack.host.executeHostTool!;
  let reachedReceipt!: () => void;
  const atReceipt = new Promise<void>(done => { reachedReceipt = done; });
  stack.host.executeHostTool = async (owner, definition, args, signal) => {
    if (stack.submissions.length > 0 && definition.name === "web_activity_metadata" && definition.risk !== "readonly") {
      reachedReceipt();
      await new Promise<void>((_resolve, reject) => {
        const abort = () => reject(new Error("Fixture shutdown before receipt write"));
        if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
      });
    }
    return original(owner, definition, args, signal);
  };
  const initialDrive = stack.activity.drive();
  await Promise.race([atReceipt, initialDrive.then(() => { throw new Error("Expected blocked receipt write before dispatch settled"); })]);
  await stack.activity.close(); await initialDrive;
  const [priorTurn] = await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "completed", 1200);
  const priorInbox = await eventually(() => stack.harness.inbox.listAll(stack.id), rows => rows[0]?.status === "consumed", 1200);
  expect(priorInbox).toHaveLength(1);
  const priorReceipt = stack.submissions[0]!;
  expect(priorInbox[0]!.id).toBe(priorReceipt.messageId);
  const disk = async () => (JSON.parse(await readFile(stack.path, "utf8")) as { tasks: Record<string, { claim?: { requestId: string }; status: string; deliveries: unknown[] }> }).tasks[task.id]!;
  const committed = (await disk()).claim;
  expect(committed).toMatchObject({ requestId: priorReceipt.requestId });
  await stack.sessions.close(); await stack.harness.close();

  // Reopen the real store before constructing the new service, not merely a
  // second dispatch loop over the old in-memory actor.
  const reopened = await createHarness(stack.harnessOptions); cleanup.push(() => reopened.close());
  const tools = createHostTools(reopened, stack.cwd, stack.dataDir);
  const rpc = createRuntimeRpc(reopened.runtime, { sessions: reopened.sessions, sessionService: reopened.sessionService, events: reopened.events, approvalStore: reopened.approvalStore });
  const sessionHost: SessionHost = { harness: reopened, rpc, cwd: stack.cwd, dataDir: stack.dataDir, pollDelayMs: 10, ...tools };
  const sessions = createSessionService(sessionHost); cleanup.push(() => sessions.close());
  let retrySubmissions = 0;
  let claimReturned!: () => void, release!: () => void;
  const reachedClaim = new Promise<void>(done => { claimReturned = done; });
  const held = new Promise<void>(done => { release = done; });
  let armed = true;
  const host: ActivityHost = { ...sessionHost, now: () => stack.clock.value,
    async submitPrompt(request, signal) {
      retrySubmissions++;
      await sessions.call("session/prompt", { request }, signal);
      const messageId = (await sessions.metadata.read(request.sessionId)).requests[request.requestId]?.promptId;
      if (!messageId) throw new Error("Missing real admission receipt");
      return { messageId };
    },
    async executeHostTool(owner, definition, args, signal) {
      const result = await tools.executeHostTool(owner, definition, args, signal);
      if (armed && owner === stack.id && definition.name === "web_activity_metadata" && definition.risk !== "readonly") {
        armed = false; claimReturned(); await held;
      }
      return result;
    },
  };
  const activity = createActivityService(host); cleanup.push(() => activity.close());
  const drive = activity.drive();
  await Promise.race([reachedClaim, drive.then(() => { throw new Error("Expected blocked recovered claim before dispatch settled"); })]);
  const stopping = activity.stopSessionActivity(stack.id, stack.signal);
  try {
    await eventually(disk, row => row.status === "inactive", 1200);
  } finally { release(); }
  await drive;
  expect(await stopping).toMatchObject({ activeSchedules: 0, pendingDispatches: 0, unresolvedClaims: 1 });
  expect(await disk()).toMatchObject({ claim: committed, status: "inactive", deliveries: [] });
  const request = { sessionId: stack.id, id: task.id };
  await expect(activity.call("schedule/delete", { request }, stack.signal)).rejects.toThrow("Wait for the admitted occurrence before deleting its task");
  expect(await activity.call("schedule/history", { request: { ...request, limit: 10 } }, stack.signal)).toMatchObject({ records: [] });
  await activity.drive();
  expect(retrySubmissions).toBe(0);
  expect(await reopened.inbox.listAll(stack.id)).toEqual(priorInbox);
  expect((await reopened.store.listTurns(stack.id)).map(row => [row.id, row.status])).toEqual([[priorTurn!.id, "completed"]]);
  expect(provider.calls).toHaveLength(1);
  await activity.close(); await sessions.close();
  // The production composition treats the unresolved durable claim as active
  // work. A second stop or archive must not make it disappear after reopening.
  const foreign = await reopened.runtime.createSession({ cwd: stack.cwd, agent: reopened.agents[0]! });
  const composition = await createDeepseekComposition(reopened, stack.dataDir);
  cleanup.push(() => composition.close());
  const archive = (sessionId: string, stopActivity: boolean) => composition.workspace.call("workspace/archiveSession", { request: { sessionId, stopActivity } }, stack.signal);
  for (const stop of [false, true, true]) {
    await expect(archive(stack.id, stop)).rejects.toMatchObject({ code: "workspace/session-active", details: { activity: expect.arrayContaining([{ kind: "schedule" }]) } });
    expect(await disk()).toMatchObject({ claim: committed, status: "inactive", deliveries: [] });
  }
  await expect(composition.activity.call("schedule/delete", { request: { sessionId: foreign.id, id: task.id } }, stack.signal)).resolves.toMatchObject({ deleted: false, code: "schedule_not_found" });
  await expect(archive(foreign.id, false)).resolves.toEqual({ archivedSessionIds: [foreign.id] });
  expect(await composition.harness.inbox.listAll(stack.id)).toEqual(priorInbox);
  expect((await composition.harness.store.listTurns(stack.id)).map(row => [row.id, row.status])).toEqual([[priorTurn!.id, "completed"]]);
  expect(provider.calls).toHaveLength(1);
});

it("an uncertain admission is retained as unresolved and never silently retried or shown as delivered", async () => {
  const stack = await setup(); const task = await stack.create(); stack.clock.value += 1001;
  const admitted = stack.host.submitPrompt!;
  stack.host.submitPrompt = async (request, signal) => { await admitted(request, signal); throw Object.assign(new Error("Lost admission acknowledgement"), { code: "session/admission-uncertain" }); };
  await stack.activity.drive(); const restarted = createActivityService(stack.host); cleanup.push(() => restarted.close()); await restarted.drive();
  expect(stack.submissions).toHaveLength(1); expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1);
  const rows = await stack.activity.call("schedule/catalog", {}, stack.signal) as Array<{ status: string; lastDelivery?: unknown }>;
  expect(rows[0]).toMatchObject({ status: "inactive" }); expect(rows[0]!.lastDelivery).toBeUndefined();
  expect(await stack.activity.sessionActivity(stack.id, stack.signal)).toMatchObject({ activeSchedules: 0, pendingDispatches: 0, unresolvedClaims: 1 });
  await expect(stack.call("schedule/update", { sessionId: stack.id, id: task.id, expected: task, title: "retry" })).resolves.toMatchObject({ code: "schedule_ended" });
});

it("task CAS persists one edit, preserves equivalent targets, and fences another session's task", async () => {
  const stack = await setup(); await stack.create({ every_seconds: 60 });
  const task = (await stack.call("schedule/list", { sessionId: stack.id }) as Array<{ id: string; scheduledAt: string }>)[0]!;
  const requests = ["first", "second"].map(title => stack.call("schedule/update", { sessionId: stack.id, id: task.id, expected: task, title }));
  const results = await Promise.all(requests) as Array<{ updated: boolean; code?: string; record?: { scheduledAt: string; title: string } }>;
  expect(results.filter(item => item.updated)).toHaveLength(1); expect(results.filter(item => item.code === "schedule_conflict")).toHaveLength(1);
  expect(results.find(item => item.updated)!.record!.scheduledAt).toBe(task.scheduledAt);
  const foreign = await stack.sessions.call("session/create", { request: {} }, stack.signal) as { sessionId: string };
  expect(await stack.call("schedule/delete", { sessionId: foreign.sessionId, id: task.id })).toMatchObject({ deleted: false, code: "schedule_not_found" });
  expect(await stack.call("schedule/history", { sessionId: foreign.sessionId, id: task.id, limit: 10 })).toMatchObject({ code: "schedule_not_found" });
  expect(await stack.call("schedule/list", { sessionId: stack.id })).toHaveLength(1);
  await expect(stack.call("schedule/history", { sessionId: stack.id, id: task.id, limit: 0 })).rejects.toMatchObject({ code: "gateway/bad-request" });
});

it("an unknown schedule namespace cannot fall through into a real durable task update", async () => {
  const stack = await setup(); await stack.create({ every_seconds: 60 });
  const task = (await stack.call("schedule/list", { sessionId: stack.id }) as Array<{ id: string; title: string }>)[0]!;
  await expect(stack.call("schedule/unknown", { sessionId: stack.id, id: task.id, expected: task, title: "unowned endpoint mutation" })).rejects.toMatchObject({ code: "gateway/not-found" });
  expect(await stack.call("schedule/list", { sessionId: stack.id })).toMatchObject([{ title: task.title }]);
});

it("a task postponed after the timer snapshot is never admitted before its current committed target", async () => {
  const stack = await setup(); await stack.create();
  const record = (await stack.call("schedule/list", { sessionId: stack.id }) as Array<{ id: string }>)[0]!;
  stack.clock.value += 1001;
  const original = stack.host.executeHostTool!; let armed = true; let arrived!: () => void; let release!: () => void;
  const observed = new Promise<void>(done => { arrived = done; }); const held = new Promise<void>(done => { release = done; });
  stack.host.executeHostTool = async (owner, definition, args, signal) => {
    const result = await original(owner, definition, args, signal);
    if (armed && owner === undefined && definition.name === "web_activity_metadata" && definition.risk === "readonly") {
      armed = false; arrived(); await held;
    }
    return result;
  };
  const drive = stack.activity.drive(); await observed;
  const target = new Date(stack.clock.value + 60_000).toISOString();
  expect(await stack.call("schedule/update", { sessionId: stack.id, id: record.id, expected: record, change: { kind: "at", at: target } })).toMatchObject({ updated: true });
  release(); await drive;
  expect(stack.submissions).toHaveLength(0); expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(0);
  stack.clock.value += 60_001; await stack.activity.drive();
  expect(stack.submissions).toHaveLength(1); expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1);
});

it("stop owns the gap after a durable claim commit and before its carrier receives that claim", async () => {
  const stack = await setup(); const task = await stack.create(); stack.clock.value += 1001;
  const original = stack.host.executeHostTool!; let armed = true; let arrived!: () => void; let release!: () => void;
  const committed = new Promise<void>(done => { arrived = done; }); const held = new Promise<void>(done => { release = done; });
  stack.host.executeHostTool = async (owner, definition, args, signal) => {
    const result = await original(owner, definition, args, signal);
    if (armed && owner === stack.id && definition.name === "web_activity_metadata" && definition.risk !== "readonly") {
      armed = false; arrived(); await held;
    }
    return result;
  };
  const drive = stack.activity.drive(); await committed;
  expect(await stack.activity.sessionActivity(stack.id, stack.signal)).toMatchObject({ pendingDispatches: 1, unresolvedClaims: 1 });
  const stopping = stack.activity.stopSessionActivity(stack.id, stack.signal);
  await eventually(() => stack.activity.call("schedule/catalog", {}, stack.signal) as Promise<Array<{ status: string }>>, rows => rows[0]?.status === "inactive");
  release(); await drive;
  expect(await stopping).toMatchObject({ activeSchedules: 0, pendingDispatches: 0, unresolvedClaims: 0 });
  expect(stack.submissions).toHaveLength(0); expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(0);
  const disk = JSON.parse(await readFile(stack.path, "utf8")) as { tasks: Record<string, { claim?: unknown }> };
  expect(disk.tasks[task.id]!.claim).toBeUndefined();
});

it("two browser generations independently receive only committed task invalidations", async () => {
  const stack = await setup();
  const controllers = [new AbortController(), new AbortController()];
  const streams = controllers.map(controller => stack.sessions.stream("$events", {}, controller.signal)[Symbol.asyncIterator]());
  cleanup.push(async () => { controllers.forEach(controller => controller.abort()); await Promise.all(streams.map(stream => stream.return?.())); });
  const ready = await Promise.all(streams.map(stream => stream.next()));
  expect(ready.map(item => item.value)).toMatchObject([{ type: "ready" }, { type: "ready" }]);
  expect((ready[0]!.value as { clientId: string }).clientId).not.toBe((ready[1]!.value as { clientId: string }).clientId);
  async function changed(stream: AsyncIterator<unknown>) {
    for (let i = 0; i < 30; i++) {
      const message = await stream.next();
      if ((message.value as { event?: string })?.event === "schedule/changed") return message.value;
      if (message.done) break;
    }
    throw new Error("Actual session event generation did not deliver committed task invalidation");
  }
  const task = await stack.create();
  expect(await Promise.all(streams.map(changed))).toEqual([{ type: "emit", event: "schedule/changed", args: [] }, { type: "emit", event: "schedule/changed", args: [] }]);
  expect(stack.publications).toEqual([{ topic: "schedule/changed", args: [] }]);
  const foreign = await stack.sessions.call("session/create", { request: {} }, stack.signal) as { sessionId: string };
  await stack.call("schedule/delete", { sessionId: foreign.sessionId, id: task.id });
  expect(stack.publications).toHaveLength(1);
  await stack.call("schedule/delete", { sessionId: stack.id, id: task.id });
  expect(await Promise.all(streams.map(changed))).toEqual([{ type: "emit", event: "schedule/changed", args: [] }, { type: "emit", event: "schedule/changed", args: [] }]);
  expect(stack.publications).toHaveLength(2);
});

it("stopping one session's actual schedules never disables a different session's timers", async () => {
  const stack = await setup(); await stack.create(); const other = await stack.sessions.call("session/create", { request: {} }, stack.signal) as { sessionId: string };
  await stack.activity.call("commands/execute", { agentId: other.sessionId, line: '/schedule {"title":"other","prompt":"other followup","after_seconds":1}', submittedAttachments: [] }, stack.signal);
  expect(await stack.activity.stopSessionActivity(stack.id, stack.signal)).toMatchObject({ activeSchedules: 0, pendingDispatches: 0 });
  stack.clock.value += 1001; await stack.activity.drive();
  expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(0); expect(await stack.harness.inbox.listAll(other.sessionId as SessionId)).toHaveLength(1);
});

it("model task writes obey the actual frozen deny policy and never dispatch the inner metadata write", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("schedule_create", { title: "Denied", prompt: "never run", after_seconds: 60 }), ScriptedModelProvider.text("Denied observed")]);
  const stack = await setup({ provider, denyModelEdits: true });
  await stack.sessions.call("session/prompt", { request: { requestId: "deny-task", sessionId: stack.id, mode: "queue", content: [{ type: "text", text: "Attempt denied task" }] } }, stack.signal);
  // Wait for the durable turn, including the denial and follow-up model call.
  // The short polling loop can expire during journal flushes on Windows.
  await expect.poll(async () => (await stack.harness.store.listTurns(stack.id)).map(turn => turn.status),
    { timeout: 30_000, interval: 50 }).toEqual(["completed"]);
  expect(await stack.activity.call("schedule/catalog", {}, stack.signal)).toEqual([]);
  expect((await stack.harness.events.list(stack.id)).some(event => event.type === "security.permission_denied" && event.payload.tool === "schedule_create")).toBe(true);
  expect((await stack.harness.events.list(stack.id)).some(event => event.type === "tool.started" && event.payload.tool === "schedule_create")).toBe(false);
});

it("model task creation requires the real outer approval and denial leaves no task", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("schedule_create", { title: "Approval", prompt: "guarded", after_seconds: 60 }), ScriptedModelProvider.text("Declined")]);
  const stack = await setup({ provider });
  await stack.sessions.call("session/prompt", { request: { requestId: "approve-task", sessionId: stack.id, mode: "queue", content: [{ type: "text", text: "Create reminder" }] } }, stack.signal);
  const approvals = await eventually(async () => stack.harness.approvalStore.listPending(stack.id), values => values.length === 1);
  expect(approvals[0]!.target).toBe(stack.path); expect(approvals[0]!.action).toBe("edit");
  expect(await stack.activity.call("schedule/catalog", {}, stack.signal)).toEqual([]);
  stack.harness.approvalStore.resolve(approvals[0]!.id, "deny", "web");
  await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "completed");
  expect(await stack.activity.call("schedule/catalog", {}, stack.signal)).toEqual([]);
});

it("a granted model approval persists the true task, while an absent sandbox capability still refuses it", async () => {
  for (const admitted of [true, false]) {
    const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("schedule_create", { title: "Approved", prompt: "guarded followup", after_seconds: 60 }), ScriptedModelProvider.text("Tool outcome observed")]);
    const stack = await setup({ provider, admitTaskPath: admitted });
    await stack.sessions.call("session/prompt", { request: { requestId: "approve-actual-task", sessionId: stack.id, mode: "queue", content: [{ type: "text", text: "Create controlled reminder" }] } }, stack.signal);
    const requests = await eventually(async () => stack.harness.approvalStore.listPending(stack.id), values => values.length === 1);
    expect(requests[0]!.target).toBe(stack.path); stack.harness.approvalStore.resolve(requests[0]!.id, "allow", "web");
    await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "completed");
    const catalog = await stack.activity.call("schedule/catalog", {}, stack.signal) as unknown[];
    expect(catalog).toHaveLength(admitted ? 1 : 0);
    if (!admitted) expect((await stack.harness.events.list(stack.id)).some(event => event.type === "security.filesystem_denied" && event.payload.tool === "schedule_create")).toBe(true);
  }
});

it("the model cannot replace the server-owned schedule path through extra tool arguments", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("schedule_create", { title: "Injected path", prompt: "guarded", after_seconds: 60, path: "/tmp/arbitrary-task.json" }), ScriptedModelProvider.text("Schema rejection observed")]);
  const stack = await setup({ provider });
  await stack.sessions.call("session/prompt", { request: { requestId: "bad-task-path", sessionId: stack.id, mode: "queue", content: [{ type: "text", text: "Attempt invalid path" }] } }, stack.signal);
  await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "completed");
  expect(stack.harness.approvalStore.listPending(stack.id)).toEqual([]); expect(await stack.activity.call("schedule/catalog", {}, stack.signal)).toEqual([]);
  expect((await stack.harness.store.listMessages(stack.id)).find(message => message.role === "tool")?.content).toContain("schema validation failed");
});

it("upstream calendar rules skip a DST gap and use the earlier instant of an overlap", async () => {
  const stack = await setup(); stack.clock.value = Date.parse("2026-03-08T00:00:00.000Z");
  const gap = await stack.create({ daily: { time: "02:30:00", time_zone: "America/New_York" } });
  expect(gap.scheduledAt).toBe("2026-03-09T06:30:00.000Z");
  stack.clock.value = Date.parse("2026-11-01T00:00:00.000Z");
  const overlap = await stack.create({ daily: { time: "01:30:00", time_zone: "America/New_York" } });
  expect(overlap.scheduledAt).toBe("2026-11-01T05:30:00.000Z");
});

it("real child-turn jobs expose retained UTF-8 output and reject a foreign parent and split-byte resume", async () => {
  const stack = await setup(); const child = await stack.harness.runtime.createSession({ agent: stack.harness.agents[0]!, cwd: stack.cwd, parentId: stack.id });
  const turn = await stack.harness.runtime.startTurn(child.id, "actual child coding task"); await (await stack.harness.sessions.load(child.id)).runTurn(turn.id);
  const controller = new AbortController(); const list = stack.activity.stream("job/list", { request: { sessionId: stack.id } }, controller.signal)[Symbol.asyncIterator]();
  const rows = (await list.next()).value as { jobs: Array<{ id: string; owner: string; status: string }> };
  expect(rows.jobs).toMatchObject([{ id: `subagent-${turn.id}`, owner: stack.id, status: "completed" }]); controller.abort(); await list.return?.();
  const frames = []; for await (const frame of stack.activity.stream("job/follow", { request: { sessionId: stack.id, jobId: rows.jobs[0]!.id } }, stack.signal)) frames.push(frame);
  expect(frames).toMatchObject([{ type: "opened", from: 0 }, { type: "output", chunks: [{ at: 0, text: "真实执行 completed" }] }, { type: "status", job: { status: "completed" } }]);
  const split = stack.activity.stream("job/follow", { request: { sessionId: stack.id, jobId: rows.jobs[0]!.id, from: 1 } }, stack.signal)[Symbol.asyncIterator]();
  await expect(split.next()).rejects.toMatchObject({ code: "job/invalid-offset" });
  const foreign = await stack.sessions.call("session/create", { request: {} }, stack.signal) as { sessionId: string };
  await expect(stack.call("job/kill", { sessionId: foreign.sessionId, jobId: rows.jobs[0]!.id })).rejects.toMatchObject({ code: "job/not-found" });
  expect(await stack.call("job/kill", { sessionId: stack.id, jobId: rows.jobs[0]!.id })).toEqual({ outcome: "already-finished" });
});

it("killing an old waiting child job never cancels a different running turn in that child", async () => {
  let calls = 0;
  const provider: ModelProvider = { id: "precise-child-job", getConfigIdentity: () => ({ implementation: "precise-child-job/v1" }), listModels: async () => [], createClient: () => ({
    async *generate(_request, signal): AsyncIterable<ModelEvent> {
      calls += 1;
      if (calls === 1) { yield* ScriptedModelProvider.toolCall("ask_user", { question: "Need original answer", reason: "choice_required", options: ["yes", "no"] }); return; }
      yield { type: "text_delta", text: "running another turn", timestamp: Date.now() };
      await new Promise<void>(done => { if (signal.aborted) done(); else signal.addEventListener("abort", () => done(), { once: true }); });
    },
  }) };
  const stack = await setup({ provider });
  const child = await stack.harness.runtime.createSession({ agent: stack.harness.agents[0]!, cwd: stack.cwd, parentId: stack.id });
  const actor = await stack.harness.sessions.load(child.id);
  const old = await stack.harness.runtime.startTurn(child.id, "old waiting task"); await actor.runTurn(old.id);
  expect((await stack.harness.store.getTurn(old.id))!.status).toBe("waiting_for_user");
  const next = await stack.harness.runtime.startTurn(child.id, "different current task"); const running = actor.runTurn(next.id);
  await eventually(() => stack.harness.events.list(child.id), values => values.some(event => event.type === "model.delta" && event.turnId === next.id));
  await expect(stack.call("job/kill", { sessionId: stack.id, jobId: `subagent-${old.id}` })).rejects.toMatchObject({ code: "job/cancellation-unavailable" });
  expect(actor.status().activeTurn?.turnId).toBe(next.id); expect((await stack.harness.store.getTurn(next.id))!.status).toBe("running");
  expect(await stack.call("job/kill", { sessionId: stack.id, jobId: `subagent-${next.id}` })).toEqual({ outcome: "requested" });
  await running;
  expect((await stack.harness.store.getTurn(next.id))!.status).toBe("cancelled"); expect((await stack.harness.store.getTurn(old.id))!.status).toBe("waiting_for_user");
});

it.each(["jsonl", "sqlite"] as const)("Web cancellation of a recovered ask at the iteration cap remains cancellation (%s)", async dataStore => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "dsh-cancel-parked-cap-")));
  cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  let calls = 0;
  const provider: ModelProvider = {
    id: "parked-cap", getConfigIdentity: () => ({ implementation: "parked-cap/v1" }),
    listModels: async () => [], createClient: () => ({
      async *generate(): AsyncIterable<ModelEvent> {
        calls++;
        if (calls > 3) { yield* ScriptedModelProvider.text("New queued task completed"); return; }
        yield* ScriptedModelProvider.toolCall("ask_user", { question: "Choose a target", reason: "choice_required", options: ["yes", "no"] });
      },
    }),
  };
  const config = { cwd: directory, dataDir: directory, dataStore, profile: "interactive" as const,
    maxIterationsPerTurn: 1, modelProvider: provider, model: { providerId: provider.id, modelId: "scripted-model" } };
  const initial = await createHarness(config); cleanup.push(() => initial.close());
  const root = await initial.runtime.createSession({ agent: initial.agents[0]!, cwd: directory });
  const child = await initial.runtime.createSession({ agent: initial.agents[0]!, cwd: directory, parentId: root.id });
  const foreign = await initial.runtime.createSession({ agent: initial.agents[0]!, cwd: directory });
  const parked: Array<{ owner: Session; turn: Turn; ask: AskUserRequest }> = [];
  for (const owner of [root, child, foreign]) {
    const turn = await initial.runtime.startTurn(owner.id, "Ask on the last permitted iteration");
    const actor = await initial.sessions.load(owner.id);
    const outcome = await actor.runTurn(turn.id);
    expect(outcome.status).toBe("waiting_for_user");
    const ask = (await initial.askUserStore!.listPending(owner.id))[0]!;
    const checkpoint = await initial.checkpointStore!.loadLatest(owner.id);
    expect(checkpoint).toMatchObject({ turnId: turn.id, phase: "waiting_user", iteration: 1 });
    parked.push({ owner, turn, ask });
  }
  expect(calls).toBe(3);
  await initial.close();
  const reopened = await createHarness(config); cleanup.push(() => reopened.close());
  const tools = createHostTools(reopened, directory, directory);
  const rpc = createRuntimeRpc(reopened.runtime, { sessions: reopened.sessions, sessionService: reopened.sessionService,
    events: reopened.events, approvalStore: reopened.approvalStore });
  const activity = createActivityService({ harness: reopened, rpc, cwd: directory, dataDir: directory, ...tools });
  cleanup.push(() => activity.close()); const signal = new AbortController().signal;
  const interrupt = (parentSessionId: SessionId) => activity.call("subagent/interruptByParent", { parentSessionId, childSessionId: child.id, mode: "continuable" }, signal);
  await expect(interrupt(foreign.id)).rejects.toMatchObject({ code: "subagent/unauthorized" });
  const command = () => activity.call("commands/execute", { agentId: root.id, line: "/cancel", submittedAttachments: [] }, signal);
  expect(await command()).toMatchObject({ result: { kind: "success" } });
  expect(await interrupt(root.id)).toEqual({ accepted: true });
  expect(await Promise.all(parked.map(async ({ turn }) => (await reopened.store.getTurn(turn.id))?.status))).toEqual(["cancelled", "cancelled", "waiting_for_user"]);
  for (const { owner, turn, ask } of parked.slice(0, 2)) {
    expect(await reopened.askUserStore!.get(ask.id)).toMatchObject({ status: "withdrawn" });
    const events = (await reopened.events.list(owner.id)).filter(event => event.turnId === turn.id);
    expect(events.filter(event => event.type === "turn.cancelled")).toHaveLength(1);
    expect(events.filter(event => event.type === "run.limit_reached" || event.type === "turn.failed")).toEqual([]);
    expect(events.filter(event => event.type === "model.started")).toHaveLength(1);
    expect(await reopened.store.listTurns(owner.id)).toHaveLength(1);
  }
  expect(await reopened.askUserStore!.get(parked[2]!.ask.id)).toMatchObject({ status: "pending" });
  expect(await command()).toMatchObject({ result: { kind: "success" } });
  expect(await interrupt(root.id)).toEqual({ accepted: true });
  expect(calls).toBe(3);
  for (const { owner, turn } of parked.slice(0, 2)) {
    expect((await reopened.events.list(owner.id)).filter(event => event.turnId === turn.id && event.type === "turn.cancelled")).toHaveLength(1);
  }
  // The parked cancellation must release its slot; a later actual Web queue
  // request can execute independently and never reenter the cancelled ask.
  const sessions = createSessionService({ harness: reopened, rpc, cwd: directory, dataDir: directory, ...tools });
  cleanup.push(() => sessions.close());
  const followup = { sessionId: root.id, requestId: "after-cap-cancel", mode: "queue", content: [{ type: "text", text: "A new independent task" }] };
  await sessions.call("session/prompt", { request: followup }, signal);
  await sessions.call("session/prompt", { request: followup }, signal);
  const completed = await eventually(() => reopened.store.listTurns(root.id), rows => rows.length === 2 && rows.some(row => row.status === "completed"));
  expect(completed.find(row => row.id === parked[0]!.turn.id)?.status).toBe("cancelled");
  expect(await reopened.inbox.listAll(root.id)).toHaveLength(1);
  expect(calls).toBe(4);
});

it("Web cancel does not reclaim a newer actor slot after the interrupt has joined", async () => {
  let calls = 0, started!: () => void;
  const runningModel = new Promise<void>(done => { started = done; });
  const provider: ModelProvider = {
    id: "cancel-slot", getConfigIdentity: () => ({ implementation: "cancel-slot/v1" }), listModels: async () => [],
    createClient: () => ({ async *generate(_request, signal): AsyncIterable<ModelEvent> {
      if (++calls === 1) { yield* ScriptedModelProvider.toolCall("ask_user", { question: "Old pause", reason: "choice_required" }); return; }
      started(); await new Promise<void>(done => { if (signal.aborted) done(); else signal.addEventListener("abort", () => done(), { once: true }); });
    } }),
  };
  const stack = await setup({ provider });
  const actor = await stack.harness.sessions.load(stack.id);
  const waiting = await stack.harness.runtime.startTurn(stack.id, "Waiting turn");
  expect((await actor.runTurn(waiting.id)).status).toBe("waiting_for_user");
  // A real fresh followup wins the slot in the awaited RPC/result boundary.
  // The Web command must not take back the slot to run the old paused turn.
  const invoke = stack.host.rpc.invoke.bind(stack.host.rpc);
  let nextId: string | undefined;
  const spy = vi.spyOn(stack.host.rpc, "invoke").mockImplementation(async (method, params, context) => {
    const result = await invoke(method, params, context);
    if (method === "session.interrupt" && nextId === undefined) {
      await actor.enqueueFollowup({ sessionId: stack.id, text: "A newer followup" });
      await runningModel;
      nextId = actor.status().activeTurn?.turnId;
    }
    return result;
  });
  try {
    const result = await stack.command("/cancel");
    expect(result).toMatchObject({ result: { kind: "error", text: expect.stringContaining("another turn was not interrupted") } });
    expect(nextId).toBeDefined(); expect(nextId).not.toBe(waiting.id);
    expect(actor.status().activeTurn?.turnId).toBe(nextId);
    expect(await stack.harness.store.getTurn(waiting.id)).toMatchObject({ status: "waiting_for_user" });
    expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1);
    expect(calls).toBe(2);
  } finally { spy.mockRestore(); await actor.interrupt(); }
});

it("Web cancel refuses a recovered user pause with no genuine checkpoint", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "dsh-cancel-parked-no-checkpoint-")));
  cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("ask_user", { question: "Choose a target", reason: "choice_required" })]);
  const config = { cwd: directory, dataDir: directory, profile: "interactive" as const, featureFlags: { checkpoint: false },
    modelProvider: provider, model: { providerId: provider.id, modelId: "scripted-model" } };
  const initial = await createHarness(config); cleanup.push(() => initial.close());
  const owner = await initial.runtime.createSession({ agent: initial.agents[0]!, cwd: directory });
  const turn = await initial.runtime.startTurn(owner.id, "Ask with checkpoint disabled");
  const actor = await initial.sessions.load(owner.id);
  expect((await actor.runTurn(turn.id)).status).toBe("waiting_for_user");
  const ask = (await initial.askUserStore!.listPending(owner.id))[0]!;
  await initial.close();
  const reopened = await createHarness(config); cleanup.push(() => reopened.close());
  const rpc = createRuntimeRpc(reopened.runtime, { sessions: reopened.sessions, sessionService: reopened.sessionService,
    events: reopened.events, approvalStore: reopened.approvalStore });
  const activity = createActivityService({ harness: reopened, rpc, cwd: directory, dataDir: directory,
    ...createHostTools(reopened, directory, directory) });
  cleanup.push(() => activity.close());
  const result = await activity.call("commands/execute", { agentId: owner.id, line: "/cancel", submittedAttachments: [] }, new AbortController().signal);
  expect(result).toMatchObject({ result: { kind: "error", text: expect.stringContaining("no intact question-pause checkpoint") } });
  expect(await reopened.store.getTurn(turn.id)).toMatchObject({ status: "waiting_for_user" });
  expect(await reopened.askUserStore!.get(ask.id)).toMatchObject({ status: "pending" });
  const events = (await reopened.events.list(owner.id)).filter(event => event.turnId === turn.id);
  expect(events.filter(event => event.type === "model.started")).toHaveLength(1);
  expect(events.filter(event => event.type === "turn.cancelled" || event.type === "turn.failed")).toEqual([]);
});

it("official boot catalog DTOs use real native roles and validate the observed inspect directory", async () => {
  const stack = await setup();
  const roles = await stack.activity.call("agentPresets/list", {}, stack.signal) as { presets: Array<{ id: string; isDefault: boolean }> };
  expect(roles.presets.map(row => row.id)).toEqual(stack.harness.agents.map(agent => agent.name)); expect(roles.presets[0]!.isDefault).toBe(true);
  expect(await stack.activity.call("permissionPresets/catalog", {}, stack.signal)).toMatchObject({ defaultPreset: "interactive", options: [{ value: "interactive" }] });
  expect(await stack.activity.call("dynamicCordisRunner/syncInspectManifest", { providers: [{ id: "actual-observed-client-provider", description: "client-side read directory", methods: [{ name: "read", description: "read-only", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] }] }, stack.signal)).toBeNull();
  await expect(stack.activity.call("dynamicCordisRunner/syncInspectManifest", { providers: [{ id: "duplicate", description: "", methods: [] }, { id: "duplicate", description: "", methods: [] }] }, stack.signal)).rejects.toMatchObject({ code: "gateway/bad-request" });
  await expect(stack.activity.call("dynamicCordisRunner/invoke", {}, stack.signal)).rejects.toMatchObject({ code: "cordis/unavailable" });
  await expect(stack.activity.call("pluginManager/installBundle", { spec: "anything" }, stack.signal)).rejects.toMatchObject({ code: "plugin-manager/unavailable" });
  await expect(stack.activity.call("activity/unknown", {}, stack.signal)).rejects.toMatchObject({ code: "gateway/not-found" });
});

it("native preset identity is projected and selecting that same frozen preset is idempotent", async () => {
  const stack = await setup();
  const actual = await stack.harness.runtime.getSessionAgent(stack.id);
  expect(await stack.activity.call("agentPresets/select", { agentId: stack.id, agentPreset: actual.id }, stack.signal)).toBe(actual.name);
  expect(await stack.activity.call("agentPresets/select", { agentId: stack.id, agentPreset: actual.name }, stack.signal)).toBe(actual.name);
  await expect(stack.activity.call("agentPresets/select", { agentId: stack.id, agentPreset: "missing-native-role" }, stack.signal)).rejects.toMatchObject({ code: "agent-preset/not-found" });
  const projected = projectSessionHistory({ session: (await stack.harness.store.getSession(stack.id))!, messages: [], events: [] });
  expect(projected.projections.values.agentPreset).toBe(actual.id);
});

it("the process permission catalog describes the actual registered default agent policy", async () => {
  const stack = await setup({ denyModelEdits: true });
  const catalog = await stack.activity.call("permissionPresets/catalog", {}, stack.signal) as { options: Array<{ description: string }> };
  expect(catalog.options[0]!.description).toContain("file edits deny");
  expect(catalog.options).toHaveLength(1);
});

it("the displayed todo timeline is derived from actual successful native update_plan calls", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("update_plan", { mutations: [{ op: "set_plan", steps: ["Inspect", "Verify"] }] }),
    ScriptedModelProvider.toolCall("update_plan", { mutations: [{ op: "mark_completed", step: "Inspect" }] }), ScriptedModelProvider.text("Verified actual plan")]);
  const stack = await setup({ provider });
  const started = performance.now();
  let observed: { elapsedMs: number; statuses: string[]; actor?: string; lastEvent?: string } = { elapsedMs: 0, statuses: [] };
  // Failure diagnostics use facts already observed by the polling owner. Never
  // await a stalled store in the failure hook or log private Turn.input text.
  onTestFailed(() => console.error("Error: activity-timeline", JSON.stringify(observed)));
  await stack.sessions.call("session/prompt", { request: { requestId: "native-plan", sessionId: stack.id, mode: "queue", content: [{ type: "text", text: "Make and complete plan" }] } }, stack.signal);
  const actor = await stack.harness.sessions.load(stack.id);
  // Admission is not completion. Three model requests and two durable native
  // plan updates can legitimately outlive the helper's 400 x 5ms polling span.
  await expect.poll(async () => {
    const turns = await stack.harness.store.listTurns(stack.id);
    observed = { elapsedMs: Math.round(performance.now() - started), statuses: turns.slice(0, 4).map(turn => turn.status), actor: actor.executionState };
    const events = await stack.harness.events.list(stack.id);
    observed.lastEvent = events.at(-1)?.type;
    return turns[0]?.status === "completed";
  }, { timeout: 30000, interval: 50 }).toBe(true);
  const projection = projectSessionHistory({ session: (await stack.harness.store.getSession(stack.id))!, messages: await stack.harness.store.listMessages(stack.id), events: await stack.harness.events.list(stack.id) });
  expect(projection.projections.values.todos).toEqual([{ content: "Inspect", status: "completed" }, { content: "Verify", status: "pending" }]);
  expect(projection.records.filter(record => record.event.type === "todo/write")).toHaveLength(2);
  expect(projection.records.some(record => record.event.type === "tool/call" && (record.event.data as { name?: string }).name === "exit_plan_mode")).toBe(false);
});

async function exerciseSecondarySkills(beforeAdmission?: (workspace: string, dataDir: string) => Promise<void>) {
  const skillA = await realpath(await mkdtemp(join(tmpdir(), "actual-skill-A-"))); const skillB = await realpath(await mkdtemp(join(tmpdir(), "actual-skill-B-")));
  cleanup.push(() => rm(skillA, { recursive: true, force: true })); cleanup.push(() => rm(skillB, { recursive: true, force: true }));
  for (const [path, name] of [[skillA, "primary-skill"], [skillB, "secondary-skill"]] as const) {
    await mkdir(join(path, name)); await writeFile(join(path, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} real metadata\nversion: "1.0.0"\n---\nActual body\n`);
  }
  // A unique temporary directory can still hash to an occupied fixed lease
  // port. Reallocate the disposable setup, never the live owner or task.
  const prepared = await allocateAvailableLeaseFixture(async () => {
    vi.stubEnv("AR_SKILL_ROOTS", skillA); const stack = await setup();
    const workspace = join(stack.directory, "secondary"); await mkdir(workspace); vi.stubEnv("AR_SKILL_ROOTS", skillB);
    const owners = await createOwnerManager(stack.harness, { dataDir: stack.dataDir, executeHostTool: stack.tools.executeHostTool,
      workspace: async () => ({ path: workspace, workspaceId: "secondary" }) }); cleanup.push(() => owners.close());
    await beforeAdmission?.(workspace, stack.dataDir);
    const child = await owners.createSession("secondary", stack.signal);
    return { stack, owners, child };
  }, cleanup);
  const { stack, owners, child } = prepared;
  const service = createActivityService({ ...stack.host, harness: owners.harnessFacade, rpc: owners.rpcFacade, resolveHarness: owners.ownerOf }); cleanup.push(() => service.close());
  const primary = await service.call("skills/list", { request: { sessionId: stack.id } }, stack.signal) as { skills: Array<{ name: string }> };
  const secondary = await service.call("skills/list", { request: { sessionId: child.id } }, stack.signal) as { skills: Array<{ name: string }> };
  expect(primary.skills.map(skill => skill.name)).toEqual(["primary-skill"]); expect(secondary.skills.map(skill => skill.name)).toEqual(["secondary-skill"]);
  return stack;
}

it("a real secondary workspace skill catalog resolves its own captured Harness roots", async () => {
  await exerciseSecondarySkills();
});

it("an occupied derived owner lease reallocates the entire secondary skill setup without stealing the live lock", async () => {
  let blocker: DataDirLease | undefined;
  let blockedPath: string | undefined;
  let rejectedRoot: string | undefined;
  let attempts = 0;
  try {
    const stack = await exerciseSecondarySkills(async (workspace, dataDir) => {
      attempts++;
      if (blocker !== undefined) return;
      const identity = createHash("sha256").update(JSON.stringify({ path: process.platform === "win32" ? workspace.toLowerCase() : workspace })).digest("hex");
      blockedPath = join(dataDir, "deepseek", "owners", identity);
      blocker = await acquireDataDirLease(blockedPath);
      if (blocker === undefined) throw new Error("Expected real owner lease");
      rejectedRoot = dataDir;
    });
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(stack.dataDir).not.toBe(rejectedRoot);
    await expect(access(dirname(rejectedRoot!))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(acquireDataDirLease(blockedPath)).rejects.toMatchObject({ code: "HARNESS_DATA_DIR_IN_USE" });
  } finally {
    await blocker?.release();
    // A second lease probe recreated the discarded fixture directory.
    if (rejectedRoot !== undefined) await rm(dirname(rejectedRoot), { recursive: true, force: true });
  }
});

async function exerciseNativeTimer(beforeSelection?: (cwd: string, dataDir: string) => Promise<void>) {
  const requests: Array<{ model: string; latestUser: string; tools: string[] }> = [];
  const server = createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += String(chunk);
    const body = JSON.parse(raw) as { model: string; messages: Array<{ role: string; content: string }>; tools: Array<{ function: { name: string } }> };
    requests.push({ model: body.model, latestUser: body.messages.findLast(message => message.role === "user")?.content ?? "", tools: body.tools.map(tool => tool.function.name) });
    const delta = requests.length === 1
      ? { tool_calls: [{ index: 0, id: "actual_native_reminder_call", type: "function", function: { name: "schedule_create", arguments: JSON.stringify({ title: "Alias reminder", prompt: "Actual timer coding followup", after_seconds: 1 }) } }] }
      : { content: requests.length === 2 ? "Approved reminder created" : "Actual timer model completed" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>((done, reject) => server.close(error => error === undefined ? done() : reject(error))));
  // A unique temporary directory can still hash to an occupied fixed lease
  // port. Reallocate the disposable setup, never the live owner or task.
  const prepared = await allocateAvailableLeaseFixture(async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "dsh-alias-real-timer-"))); cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const cwd = join(directory, "project"), dataDir = join(directory, "data"); await mkdir(cwd);
    const baseProvider = new ScriptedModelProvider([ScriptedModelProvider.text("Unselected base route")]);
    const base = await createHarness({ cwd, dataDir, profile: "interactive", modelProvider: baseProvider, model: { providerId: baseProvider.id, modelId: "scripted-model" } }); cleanup.push(() => base.close());
    const composition = await createDeepseekComposition(base, dataDir); cleanup.push(() => composition.close()); const signal = new AbortController().signal;
    await composition.catalog.call("credentials/set", { ref: "ACTUAL_TIMER_LOCAL_KEY", value: "loopback-only-timer-key" }, signal);
    await composition.catalog.call("settings/update", { ns: "llm-pi-ai", patch: { providers: { timer: { api: "openai-completions", baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKeyEnv: "ACTUAL_TIMER_LOCAL_KEY", models: [{ id: "actual-timer-model", name: "Actual local timer" }] } } } }, signal);
    const { sessionId: external } = await composition.sessions.call("session/create", { request: {} }, signal) as { sessionId: SessionId };
    await beforeSelection?.(cwd, dataDir);
    await composition.owners.selectModel(external, { providerKey: "timer", modelId: "actual-timer-model" }, signal);
    return { dataDir, base, composition, signal, external };
  }, cleanup);
  const { dataDir, base, composition, signal, external } = prepared;
  const native = composition.owners.nativeSessionId(external); expect(native).not.toBe(external); expect(composition.owners.externalSessionId(native)).toBe(external);
  await expect(composition.activity.call("schedule/list", { request: { sessionId: native } }, signal)).rejects.toMatchObject({ code: "session/not-found" });
  const owner = await composition.owners.ownerOf(external);
  expect((await owner.store.getSession(native))!.model).toEqual({ providerId: "timer", modelId: "actual-timer-model" });
  await composition.sessions.call("session/prompt", { request: { sessionId: external, requestId: "actual-alias-task", mode: "queue", content: [{ type: "text", text: "Create the real one-second reminder" }] } }, signal);
  const approvals = await eventually(async () => composition.harness.approvalStore.listPending(external), rows => rows.length === 1);
  expect(approvals[0]!.sessionId).toBe(external); expect(owner.approvalStore.listPending(native)).toHaveLength(1);
  expect(approvals[0]!.target).toBe(join(dataDir, "deepseek", "schedules.json"));
  composition.harness.approvalStore.resolve(approvals[0]!.id, "allow", "web");
  await eventually(() => owner.store.listTurns(native), turns => turns.length === 2 && turns.every(turn => turn.status === "completed"), 1200);
  const taskFile = JSON.parse(await readFile(join(dataDir, "deepseek", "schedules.json"), "utf8")) as { tasks: Record<string, { sessionId: string; status: string; deliveries: Array<{ messageId: string }> }> };
  const tasks = Object.values(taskFile.tasks); expect(tasks).toHaveLength(1); expect(tasks[0]).toMatchObject({ sessionId: external, status: "inactive" });
  const actualInbox = await owner.inbox.listAll(native), projectedInbox = await composition.harness.inbox.listAll(external);
  expect(actualInbox).toHaveLength(2); expect(projectedInbox.every(item => item.sessionId === external)).toBe(true);
  expect(tasks[0]!.deliveries[0]!.messageId).toBe(actualInbox.find(item => item.text === "Actual timer coding followup")!.id);
  expect(requests).toHaveLength(3); expect(requests.every(item => item.model === "actual-timer-model")).toBe(true); expect(requests[0]!.tools).toContain("schedule_create");
  expect(requests[2]!.latestUser).toBe("Actual timer coding followup");
  expect((await owner.store.listMessages(native)).filter(message => message.role === "assistant").map(message => message.content)).toContain("Actual timer model completed");
  expect(await base.store.listTurns(external)).toEqual([]);
  return dataDir;
}

it("a replaced Web draft schedules through its native model context and the real timer returns to the stable owner's inbox", async () => {
  await exerciseNativeTimer();
});

it("an occupied selected owner lease reallocates the draft before the real timer is admitted", async () => {
  let blocker: DataDirLease | undefined;
  let blockedPath: string | undefined;
  let rejectedRoot: string | undefined;
  let attempts = 0;
  try {
    const dataDir = await exerciseNativeTimer(async (cwd, dataDir) => {
      attempts++;
      if (blocker !== undefined) return;
      const identity = createHash("sha256").update(JSON.stringify({ path: process.platform === "win32" ? cwd.toLowerCase() : cwd, selection: { providerKey: "timer", modelId: "actual-timer-model" } })).digest("hex");
      blockedPath = join(dataDir, "deepseek", "owners", identity);
      blocker = await acquireDataDirLease(blockedPath);
      if (blocker === undefined) throw new Error("Expected real selected owner lease");
      rejectedRoot = dataDir;
    });
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(dataDir).not.toBe(rejectedRoot);
    await expect(access(dirname(rejectedRoot!))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(acquireDataDirLease(blockedPath)).rejects.toMatchObject({ code: "HARNESS_DATA_DIR_IN_USE" });
  } finally {
    await blocker?.release();
    if (rejectedRoot !== undefined) await rm(dirname(rejectedRoot), { recursive: true, force: true });
  }
});

it("a human task commit holds the real owner's draft lock until its durable acknowledgement and serializes with in-place model selection", async () => {
  const { stack, owners, draft } = await allocateAvailableLeaseFixture(async () => {
    const stack = await setup();
    const selected = new ScriptedModelProvider([ScriptedModelProvider.text("Selected route")]);
    const owners = await createOwnerManager(stack.harness, { dataDir: stack.dataDir, executeHostTool: stack.tools.executeHostTool,
      workspace: async () => ({ path: stack.cwd }), newSessionsUseChildren: true,
      extraSandboxPaths: [stack.path],
      resolveSelection: async selection => ({ modelProvider: selected, model: { providerId: selected.id, modelId: selection.modelId } }),
    }); cleanup.push(() => owners.close());
    const draft = await owners.createSession(undefined, stack.signal);
    return { stack, owners, draft };
  }, cleanup); const native = owners.nativeSessionId(draft.id);
  const tools = createHostTools(owners.harnessFacade, stack.cwd, stack.dataDir, owners.ownerOf, owners.nativeSessionId);
  let atWrite!: () => void, release!: () => void;
  const committed = new Promise<void>(done => { atWrite = done; }), held = new Promise<void>(done => { release = done; });
  const activity = createActivityService({ ...stack.host, harness: owners.harnessFacade, rpc: owners.rpcFacade, ...tools,
    withSessionLock: owners.withSessionLock, externalSessionId: owners.externalSessionId,
    executeHostTool: async (id, definition, args, signal) => {
      const result = await tools.executeHostTool(id, definition, args, signal);
      if (definition.name === "web_activity_metadata" && definition.risk !== "readonly") { atWrite(); await held; }
      return result;
    },
  }); cleanup.push(() => activity.close());
  const creating = activity.call("commands/execute", { agentId: draft.id, line: '/schedule {"title":"held","prompt":"real held task","after_seconds":60}', submittedAttachments: [] }, stack.signal);
  await committed;
  let finished = false;
  const selecting = owners.selectModel(draft.id, { providerKey: "selected", modelId: "another-model" }, stack.signal)
    .then(() => ({ accepted: true }), error => ({ accepted: false, code: (error as { code?: string }).code })).finally(() => { finished = true; });
  await new Promise<void>(done => setTimeout(done, 20)); expect(finished).toBe(false); expect(owners.nativeSessionId(draft.id)).toBe(native);
  release(); expect(await creating).toMatchObject({ result: { kind: "success" } });
  // The lock still serializes both writers; the selection then applies in place.
  expect(await selecting).toEqual({ accepted: true });
  expect(owners.nativeSessionId(draft.id)).toBe(native);
  expect((await (await owners.ownerOf(draft.id)).store.getSession(native))?.model).toMatchObject({ modelId: "another-model" });
  expect(await activity.call("schedule/list", { request: { sessionId: draft.id } }, stack.signal)).toHaveLength(1);
});
