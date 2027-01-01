import { randomUUID } from "node:crypto";
﻿import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentDefinition,
  AgentEvent,
  ApprovalRequest,
  EventStore,
  Message,
  Session,
  SessionId,
  SessionStore,
  ToolCallRequest,
  ToolExecutionContext,
  ToolOrchestrator,
  ToolResult,
  Turn,
  TurnId,
} from "@ar/contracts";
import { newAgentId, newApprovalId, newEventId } from "@ar/contracts";
import { AgentRuntime, DefaultLoadedSessionManager } from "@ar/core";
import { ScriptedModelProvider } from "@ar/model";
import { SessionService } from "@ar/session";
import { InMemoryApprovalStore } from "@ar/security";
import { createRuntimeRpc, Gateway } from "@ar/gateway";
import { WebChannelAdapter } from "./adapter.js";
import { SessionBindings, TrackingRegistry } from "./bindings.js";
import { WebServer, FROM_RE } from "./server.js";

const AGENT: AgentDefinition = {
  id: newAgentId(),
  name: "web-agent",
  description: "web console test agent",
  mode: "primary",
  model: { providerId: "scripted", modelId: "scripted-model" },
  systemPrompt: "you are a web console test agent",
  tools: {},
  permissions: { rules: [] },
  skills: {},
  limits: {},
};

/** In-memory SessionStore (mirrors gateway.test's fake — fakes are per-file). */
class MemSessionStore implements SessionStore {
  sessions = new Map<string, Session>();
  turns = new Map<string, Turn>();
  messages: Message[] = [];

  async createSession(session: Session): Promise<void> {
    this.sessions.set(session.id, session);
  }
  async getSession(id: SessionId): Promise<Session | undefined> {
    return this.sessions.get(id);
  }
  async updateSession(session: Session): Promise<void> {
    this.sessions.set(session.id, session);
  }
  async listSessions(): Promise<Session[]> {
    return [...this.sessions.values()];
  }
  async createTurn(turn: Turn): Promise<void> {
    this.turns.set(turn.id, turn);
  }
  async getTurn(id: TurnId): Promise<Turn | undefined> {
    return this.turns.get(id);
  }
  async updateTurn(turn: Turn): Promise<void> {
    this.turns.set(turn.id, turn);
  }
  async listTurns(sessionId: SessionId): Promise<Turn[]> {
    return [...this.turns.values()].filter((t) => t.sessionId === sessionId);
  }
  async appendMessage(message: Message): Promise<void> {
    this.messages.push(message);
  }
  async listMessages(sessionId: SessionId): Promise<Message[]> {
    return this.messages.filter((m) => m.sessionId === sessionId);
  }
  async listMessagesByTurn(sessionId: SessionId, turnId: TurnId): Promise<Message[]> {
    return this.messages.filter((m) => m.sessionId === sessionId && m.turnId === turnId);
  }
  async saveStateSnapshot(_sessionId: SessionId, _snapshot: Record<string, unknown>): Promise<void> {}
  async loadStateSnapshot(): Promise<Record<string, unknown> | undefined> {
    return undefined;
  }
}

/** In-memory EventStore (mirrors gateway.test's fake). */
class MemEventStore implements EventStore {
  events: AgentEvent[] = [];
  private seq = 0;

  async nextSequence(_sessionId: SessionId): Promise<number> {
    return this.seq + 1;
  }
  async appendNew(event: Omit<AgentEvent, "sequence">): Promise<AgentEvent> {
    return this.append({ ...event, sequence: -1 });
  }

  async append(event: AgentEvent): Promise<AgentEvent> {
    const seq = ++this.seq;
    const stored = { ...event, sequence: seq };
    this.events.push(stored);
    return stored;
  }
  async list(
    sessionId: SessionId,
    opts?: { afterSequence?: number; limit?: number },
  ): Promise<AgentEvent[]> {
    let list = this.events.filter((e) => e.sessionId === sessionId);
    if (opts?.afterSequence !== undefined) {
      list = list.filter((e) => e.sequence > opts.afterSequence!);
    }
    if (opts?.limit !== undefined) {
      list = list.slice(0, opts.limit);
    }
    return list;
  }
  async *stream(sessionId: SessionId, opts?: { afterSequence?: number }): AsyncIterable<AgentEvent> {
    for (const e of this.events) {
      if (e.sessionId !== sessionId) continue;
      if (opts?.afterSequence !== undefined && e.sequence <= opts.afterSequence) continue;
      yield e;
    }
  }
}

class FakeOrchestrator implements ToolOrchestrator {
  calls: ToolCallRequest[] = [];
    async executeBound(request: import("@ar/contracts").BoundToolCallRequest, ctx: import("@ar/contracts").ToolExecutionContext): Promise<import("@ar/contracts").ToolResult> {
    return this.execute(request, ctx);
  }

async execute(request: ToolCallRequest, _context: ToolExecutionContext): Promise<ToolResult> {
    this.calls.push(request);
    return { status: "success", output: "ok" };
  }
}

interface Harness {
  store: MemSessionStore;
  events: MemEventStore;
  approvalStore: InMemoryApprovalStore;
  gateway: Gateway;
  server: WebServer;
  adapter: WebChannelAdapter;
  bindings: SessionBindings;
  base: string;
  clock: { t: number };
}

const harnesses: Harness[] = [];
const readers: SseReader[] = [];

async function makeHarness(): Promise<Harness> {
  const store = new MemSessionStore();
  const events = new MemEventStore();
  const clock = { t: 1_000 };
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.text("ok"),
    ScriptedModelProvider.text("ok"),
    ScriptedModelProvider.text("ok"),
    ScriptedModelProvider.text("ok"),
  ]);
  const orchestrator = new FakeOrchestrator();
  const runtime = new AgentRuntime({
      toolRegistry: localTestToolCatalog(),
      permissiveToolResolution: true,
    store,
    events,
    modelProvider: provider,
    orchestrator,
    agents: [AGENT],
  });
  const sessionService = new SessionService({ store });
  const approvalStore = new InMemoryApprovalStore(() => clock.t);
  const sessions = new DefaultLoadedSessionManager({ runtime, store });
  const rpc = createRuntimeRpc(runtime, { sessionService, sessions, approvalStore, events });
  const bindings = new SessionBindings();
  const gatewayRpc = new TrackingRegistry(rpc, (session) => bindings.onSessionCreated(session));
  const adapter = new WebChannelAdapter();
  const gateway = new Gateway({
    rpc: gatewayRpc,
    channels: [adapter],
    sessionService,
    approvalStore,
    events,
    sessionDefaults: { agentId: AGENT.id, cwd: "C:\\work" },
    pollDelayMs: 5,
  });
  await gateway.start();
  const server = new WebServer({
    adapter,
    bindings,
    events,
    store,
    approvalStore,
    host: "127.0.0.1",
    port: 0,
    pollDelayMs: 10,
  });
  const { port } = await server.start();
  const harness: Harness = {
    store,
    events,
    approvalStore,
    gateway,
    server,
    adapter,
    bindings,
    base: `http://127.0.0.1:${port}`,
    clock,
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const reader of readers.splice(0)) reader.close();
  for (const h of harnesses.splice(0)) {
    await h.server.stop();
    await h.gateway.stop();
  }
});

const USER = "web-user-1";

function postJson(h: Harness, path: string, body: unknown): Promise<Response> {
  return fetch(`${h.base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function openSse(h: Harness, from: string = USER): Promise<SseReader> {
  const res = await fetch(`${h.base}/api/events?from=${encodeURIComponent(from)}`);
  expect(res.status).toBe(200);
  const reader = new SseReader(res);
  readers.push(reader);
  return reader;
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting");
}

interface SseFrame {
  type: string;
  [key: string]: unknown;
}

/** Incremental SSE frame reader over a fetch stream. */
class SseReader {
  private buffer = "";
  private readonly controller = new AbortController();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pendingRead?: Promise<{ value?: Uint8Array; done: boolean }>;

  constructor(response: Response) {
    const body = response.body;
    if (body === null) throw new Error("SSE response has no body");
    this.reader = body.getReader();
  }

  /**
   * Shared in-flight read: a read that loses the timeout race stays pending
   * here instead of becoming a ghost consumer of later frames.
   */
  private readNext(): Promise<{ value?: Uint8Array; done: boolean }> {
    if (this.pendingRead === undefined) {
      this.pendingRead = this.reader.read().finally(() => {
        this.pendingRead = undefined;
      });
    }
    return this.pendingRead;
  }

  async next(timeoutMs = 4000): Promise<SseFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      while (true) {
        const idx = this.buffer.indexOf("\n\n");
        if (idx === -1) break;
        const raw = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 2);
        const dataLines = raw.split("\n").filter((l) => l.startsWith("data:"));
        if (dataLines.length === 0) continue; // comment/keepalive frame
        const data = dataLines.map((l) => l.slice(5).trim()).join("\n");
        try {
          return JSON.parse(data) as SseFrame;
        } catch {
          continue;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const { value, done } = await Promise.race([
          this.readNext(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("sse read timeout")), Math.max(1, remaining)),
          ),
        ]);
        if (done) break;
        if (value !== undefined) this.buffer += new TextDecoder().decode(value);
      } catch (err) {
        if (err instanceof Error && err.message === "sse read timeout") {
          throw new Error("timed out waiting for an SSE frame");
        }
        break; // stream closed (abort/teardown)
      }
    }
    throw new Error("timed out waiting for an SSE frame");
  }

  close(): void {
    this.controller.abort();
    void this.reader.cancel().catch(() => {});
  }
}

async function waitForFrame(
  reader: SseReader,
  predicate: (frame: SseFrame) => boolean,
  timeoutMs = 8000,
): Promise<SseFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frame = await reader.next(Math.max(250, deadline - Date.now()));
    if (predicate(frame)) return frame;
  }
  throw new Error("timed out waiting for a matching SSE frame");
}

function isEvent(frame: SseFrame, type: string): boolean {
  return (
    frame.type === "event" &&
    typeof frame.event === "object" &&
    frame.event !== null &&
    (frame.event as AgentEvent).type === type
  );
}

describe("WebServer HTTP", () => {
  it("serves the index page", async () => {
    const h = await makeHarness();
    const res = await fetch(`${h.base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toMatch(/<!doctype html>/i);
    expect(html).toContain("/deepseek/transport.js");
  });

  it("serves the legacy Web entry at the documented /legacy/ URL", async () => {
    const h = await makeHarness();
    const res = await fetch(`${h.base}/legacy/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("/legacy/app.js");
    expect(html).toBe(await (await fetch(`${h.base}/legacy/index.html`)).text());
  });

  it("bootstrap returns a valid from and echoes a valid one", async () => {
    const h = await makeHarness();
    const generated = (await (await fetch(`${h.base}/api/bootstrap`)).json()) as { from: string };
    expect(generated.from).toMatch(FROM_RE);

    const echoed = (await (await fetch(`${h.base}/api/bootstrap?from=abc-12345`)).json()) as {
      from: string;
    };
    expect(echoed.from).toBe("abc-12345");

    // Invalid candidates are rejected and replaced with a fresh id.
    const replaced = (await (await fetch(`${h.base}/api/bootstrap?from=bad!from`)).json()) as {
      from: string;
    };
    expect(replaced.from).toMatch(FROM_RE);
    expect(replaced.from).not.toBe("bad!from");
  });

  it("rejects malformed message bodies", async () => {
    const h = await makeHarness();

    const empty = await postJson(h, "/api/messages", {});
    expect(empty.status).toBe(400);

    const blankText = await postJson(h, "/api/messages", { from: USER, text: "   " });
    expect(blankText.status).toBe(400);

    const missingFrom = await postJson(h, "/api/messages", { text: "hi" });
    expect(missingFrom.status).toBe(400);

    const badFrom = await postJson(h, "/api/messages", { from: "bad!from", text: "hi" });
    expect(badFrom.status).toBe(400);

    const notJson = await fetch(`${h.base}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    expect(notJson.status).toBe(400);
  });

  it("accepts a valid message and creates a session", async () => {
    const h = await makeHarness();
    const res = await postJson(h, "/api/messages", { from: USER, text: "hello agent" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const sessions = await h.store.listSessions();
    expect(sessions).toHaveLength(1);
    expect(h.bindings.get(USER)).toBe(sessions[0]!.id);
  });

  it("admits one turn for concurrent identical request IDs, but allows identical text with a fresh ID", async () => {
    const h = await makeHarness();
    const requestId = String(Date.now()) + "." + randomUUID();
    const payload = { from: USER, text: "receipt fixture", requestId };
    const send = () => postJson(h, "/api/messages", payload);
    const concurrent = await Promise.all([send(), send()]);
    expect(concurrent.some(r => r.status === 200)).toBe(true);
    for (const r of concurrent) expect([200, 202]).toContain(r.status);
    const status = await fetch(h.base + "/api/message-receipt?" + new URLSearchParams({ from: USER, requestId }));
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect(await status.json()).toEqual({ status: "accepted" });
    expect(await (await send()).json()).toEqual({ ok: true, status: "accepted" });
    const other = await fetch(h.base + "/api/message-receipt?" + new URLSearchParams({ from: "other-from", requestId }));
    expect(await other.json()).toEqual({ status: "unknown" });
    const conflict = await postJson(h, "/api/messages", { ...payload, text: "different" });
    expect(conflict.status).toBe(409);
    const id = h.bindings.get(USER)!;
    await expect.poll(async () => (await h.store.listTurns(id)).map(t => t.status)).toEqual(["completed"]);
    const fresh = await postJson(h, "/api/messages", { ...payload, requestId: String(Date.now()) + "." + randomUUID() });
    expect(fresh.status).toBe(200);
    await expect.poll(async () => (await h.store.listTurns(id)).map(t => t.status)).toEqual(["completed", "completed"]);
  });

  it("does not confirm a failed admission, and does not dispatch its request ID again", async () => {
    const h = await makeHarness();
    let dispatches = 0;
    h.adapter.onMessage(async () => { dispatches++; throw new Error("fixture admission failed"); });
    const payload = { from: USER, text: "receipt fixture", requestId: String(Date.now()) + "." + randomUUID() };
    const send = () => postJson(h, "/api/messages", payload);
    for (let i = 0; i < 2; i++) {
      const res = await send(); expect(res.status).toBe(202); expect(await res.json()).toEqual({ status: "unknown" });
    }
    expect(dispatches).toBe(1);
  });

  it("rejects non-command text on the commands endpoint", async () => {
    const h = await makeHarness();
    const res = await postJson(h, "/api/commands", { from: USER, text: "please run a turn" });
    expect(res.status).toBe(400);
  });

  it("accepts approve and cancel command shapes", async () => {
    const h = await makeHarness();
    // Unknown approval ids are the gateway's concern — the shape itself is accepted.
    const approve = await postJson(h, "/api/commands", { from: USER, text: "approve:appr_x1:allow" });
    expect(approve.status).toBe(200);
    const deny = await postJson(h, "/api/commands", { from: USER, text: "approve:appr_x1:deny" });
    expect(deny.status).toBe(200);
    const cancel = await postJson(h, "/api/commands", { from: USER, text: "cancel" });
    expect(cancel.status).toBe(200);
    const badValue = await postJson(h, "/api/commands", { from: USER, text: "approve:appr_x1:maybe" });
    expect(badValue.status).toBe(400);
    const caps = await postJson(h, "/api/commands", { from: USER, text: "Cancel" });
    expect(caps.status).toBe(400);
  });
});

describe("WebServer SSE", () => {
  it("GEN1: two tabs viewing the same session receive pushes without disconnecting each other", async () => {
    const h = await makeHarness();
    const a = await openSse(h);
    expect((await a.next()).type).toBe("hello");
    const b = await openSse(h);
    expect((await b.next()).type).toBe("hello");
    await h.adapter.send(USER, "same-session fanout");
    expect((await waitForFrame(a, frame => frame.type === "text")).text).toBe("same-session fanout");
    expect((await waitForFrame(b, frame => frame.type === "text")).text).toBe("same-session fanout");
    a.close();
    await h.adapter.send(USER, "remaining-tab");
    expect((await waitForFrame(b, frame => frame.type === "text")).text).toBe("remaining-tab");
  });

  it("GEN1: closing while the history cursor is loading never registers a dead SSE sink", async () => {
    const h = await makeHarness();
    await postJson(h, "/api/messages", { from: USER, text: "seed durable history" });
    await waitFor(async () => h.events.events.some(event => event.type === "turn.completed") ? true : undefined);
    const original = h.store.listMessages.bind(h.store);
    let release!: () => void;
    let returned!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const seeded = new Promise<void>(resolve => { returned = resolve; });
    h.store.listMessages = async id => {
      await blocked;
      returned();
      return original(id);
    };
    const reader = await openSse(h);
    reader.close();
    // Deliver the real transport close before the controlled store read ends.
    await new Promise(resolve => setTimeout(resolve, 30));
    release();
    await seeded;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(h.adapter.hasConnection(USER)).toBe(false);
  });

  it("sends a hello frame on connect", async () => {
    const h = await makeHarness();
    const reader = await openSse(h);
    const frame = await reader.next();
    expect(frame).toEqual({ type: "hello" });
  });

  it("adapter.send pushes text frames to the connected recipient only", async () => {
    const h = await makeHarness();
    const readerA = await openSse(h, "web-user-a");
    expect((await readerA.next()).type).toBe("hello");

    await h.adapter.send("web-user-a", "[run] completed turn:t1");
    const pushed = await waitForFrame(readerA, (f) => f.type === "text");
    expect(pushed.text).toBe("[run] completed turn:t1");

    // A second recipient never sees the first recipient's push.
    const readerB = await openSse(h, "web-user-b");
    expect((await readerB.next()).type).toBe("hello");
    await h.adapter.send("web-user-b", "only-b");
    expect((await waitForFrame(readerB, (f) => f.type === "text")).text).toBe("only-b");
    // A's stream is now quiet.
    await expect(readerA.next(250)).rejects.toThrow(/timed out/);
  });

  it("send to a stranger does not throw", async () => {
    const h = await makeHarness();
    await expect(h.adapter.send("nobody_here", "hello?")).resolves.toBeUndefined();
  });

  it("zero-based SSE streams include the first session event", async () => {
    const h = await makeHarness();
    const response = await postJson(h, "/api/messages", { from: USER, text: "first" });
    expect(response.status).toBe(200);
    // This fixture normally assigns one-based sequences. Both durable stores
    // use zero for the first event.
    h.events.events[0]!.sequence = 0;
    const reader = await openSse(h);
    const first = await waitForFrame(reader, frame => frame.type === "event");
    expect(first.event).toMatchObject({ sequence: 0, type: "session.created" });
  });

  it("streams a full turn as raw events and assistant text", async () => {
    const h = await makeHarness();
    const reader = await openSse(h);
    expect((await reader.next()).type).toBe("hello");

    const res = await postJson(h, "/api/messages", { from: USER, text: "hello agent" });
    expect(res.status).toBe(200);

    const seen = new Set<string>();
    // The gateway's [run] text reply and the raw event frames race each other
    // (separate poll loops), so collect both until turn.completed is observed.
    let runReply: SseFrame | undefined;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (!seen.has("turn.completed") || runReply === undefined)) {
      const frame = await reader.next(Math.max(250, deadline - Date.now()));
      if (isEvent(frame, "turn.completed")) seen.add("turn.completed");
      if (frame.type === "text" && String(frame.text).startsWith("[run]")) runReply = frame;
    }
    expect(seen.has("turn.completed")).toBe(true);
    expect(runReply?.text).toMatch(/completed/);

    const startIdx = (await h.events.list(h.bindings.get(USER) as SessionId)).length;
    const events = await h.events.list(h.bindings.get(USER) as SessionId);
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["session.created", "turn.started", "model.started", "model.completed", "turn.completed"]),
    );
    expect(startIdx).toBeGreaterThan(0);

    // Assistant text arrives as a block frame (runtime does not store deltas).
    const text = await waitForFrame(reader, (f) => f.type === "assistant_text");
    expect(text.text).toBe("ok");
  });

  it("approve command resolves a pending approval and emits human.approval", async () => {
    const h = await makeHarness();
    const reader = await openSse(h);
    await reader.next(); // hello

    await postJson(h, "/api/messages", { from: USER, text: "start" });
    const sessionId = (await h.store.listSessions())[0]!.id;
    const request: ApprovalRequest = {
      id: newApprovalId(),
      sessionId,
      agentId: AGENT.id,
      action: "exec",
      target: "rm -rf /tmp/x",
      reason: "risky command",
      createdAt: h.clock.t,
      expiresAt: h.clock.t + 60_000,
    };
    h.approvalStore.create(request);

    const res = await postJson(h, "/api/commands", {
      from: USER,
      text: `approve:${request.id}:allow`,
    });
    expect(res.status).toBe(200);

    await waitForFrame(reader, (f) => f.type === "text" && String(f.text).startsWith("[approve]"));
    const human = await waitFor(
      async () =>
        (await h.events.list(sessionId)).find((e) => e.type === "human.approval"),
    );
    expect(human.payload).toMatchObject({ approvalId: request.id, value: "allow" });
  });

  it("U3 marks real pending approval frames and disables their resolved history replay", async () => {
    const h = await makeHarness();
    await postJson(h, "/api/messages", { from: USER, text: "start work" });
    const sessionId = h.bindings.get(USER)!;
    await waitFor(async () => (await h.store.listTurns(sessionId))[0]?.status === "completed" ? true : undefined);
    const request: ApprovalRequest = {
      id: newApprovalId(), sessionId, agentId: AGENT.id, action: "exec",
      target: "npm install", reason: "dependency changes", policyRule: "install-review",
      createdAt: h.clock.t, expiresAt: h.clock.t + 60_000,
    };
    h.approvalStore.create(request);
    const original = await h.events.appendNew({
      id: newEventId(), sessionId, timestamp: h.clock.t, type: "approval.created",
      payload: { approvalId: request.id, target: request.target, reason: request.reason },
    });
    const reader = await openSse(h);
    await reader.next(); // hello
    const pending = await waitForFrame(reader, (f) => isEvent(f, "approval.created"));
    expect((pending.event as AgentEvent).payload).toMatchObject({
      approvalId: request.id, pending: true, sessionId, expiresAt: request.expiresAt,
      action: request.action, agentId: request.agentId, policyRule: request.policyRule,
    });
    expect((await h.events.list(sessionId)).find((e) => e.id === original.id)).toEqual(original);

    const decision = await postJson(h, "/api/commands", { from: USER, text: `approve:${request.id}:allow` });
    expect(decision.status).toBe(200);
    expect(h.approvalStore.listPending()).toHaveLength(0);
    // Reconnecting replays old events. The service must explicitly distinguish
    // the old created event from a request that can still be decided.
    const replayReader = await openSse(h);
    await replayReader.next();
    const replay = await waitForFrame(replayReader, (f) => isEvent(f, "approval.created"));
    expect((replay.event as AgentEvent).payload).toMatchObject({ approvalId: request.id, pending: false });
    expect((replay.event as AgentEvent).id).toBe(original.id);
    expect((await h.events.list(sessionId)).find((e) => e.id === original.id)).toEqual(original);
  });

  it.each(["allow", "deny"] as const)("U3 refuses a foreign browser's %s and keeps the owner's approval pending", async (value) => {
    const h = await makeHarness();
    const owner = "web-owner-user";
    const other = "web-other-user";
    await postJson(h, "/api/messages", { from: owner, text: "owner's task" });
    const sessionId = h.bindings.get(owner)!;
    await waitFor(async () => (await h.store.listTurns(sessionId))[0]?.status === "completed" ? true : undefined);
    await postJson(h, "/api/messages", { from: other, text: "other task" });
    const otherSessionId = h.bindings.get(other)!;
    expect(otherSessionId).not.toBe(sessionId);
    await waitFor(async () => (await h.store.listTurns(otherSessionId))[0]?.status === "completed" ? true : undefined);
    const reader = await openSse(h, other);
    await reader.next(); // hello
    const request: ApprovalRequest = {
      id: newApprovalId(), sessionId, agentId: AGENT.id, action: "exec",
      target: "npm install", reason: "dependency changes require approval",
      createdAt: h.clock.t, expiresAt: h.clock.t + 60_000,
    };
    h.approvalStore.create(request);
    const eventsBefore = await h.events.list(sessionId);

    const res = await postJson(h, "/api/commands", { from: other, text: `approve:${request.id}:${value}` });
    // The HTTP endpoint acknowledges command delivery; the Gateway decision
    // is delivered over the browser's real SSE stream.
    expect(res.status).toBe(200);
    const refused = await waitForFrame(reader, (f) => f.type === "text" && String(f.text).startsWith("[approve]"));
    expect(String(refused.text)).toContain("error: approval does not belong");
    expect(h.approvalStore.listPending()).toEqual([request]);
    expect(await h.events.list(sessionId)).toEqual(eventsBefore);
    expect((await h.events.list(otherSessionId)).some((e) => e.type === "human.approval")).toBe(false);

    const ownerReply = await postJson(h, "/api/commands", { from: owner, text: `approve:${request.id}:${value}` });
    expect(ownerReply.status).toBe(200);
    expect(h.approvalStore.listPending()).toHaveLength(0);
    const human = (await h.events.list(sessionId)).filter((e) => e.type === "human.approval");
    expect(human).toHaveLength(1);
    expect(human[0]?.payload).toMatchObject({ approvalId: request.id, value, decidedBy: `web:${owner}` });
  });

  it("history and sessions endpoints report the stored session", async () => {
    const h = await makeHarness();
    await postJson(h, "/api/messages", { from: USER, text: "hello agent" });
    const sessionId = h.bindings.get(USER);
    await waitFor(async () => {
      const turns = sessionId === undefined ? [] : await h.store.listTurns(sessionId);
      return turns[0]?.status === "completed" ? turns[0] : undefined;
    });

    const history = (await (await fetch(`${h.base}/api/history?from=${USER}`)).json()) as {
      sessionId: string | null;
      messages: Message[];
    };
    expect(history.sessionId).toBe(sessionId);
    const roles = history.messages.map((m) => m.role);
    expect(roles).toContain("user");
    expect(roles).toContain("assistant");
    expect(history.messages.find((m) => m.role === "assistant")?.content).toBe("ok");

    const list = (await (await fetch(`${h.base}/api/sessions`)).json()) as {
      sessions: Array<{ from: string; sessionId: string; firstText?: string }>;
    };
    expect(list.sessions).toContainEqual(
      expect.objectContaining({ from: USER, sessionId, firstText: "hello agent" }),
    );
  });
});

describe("Frontend assets", () => {
  it("app.js parses under node --check", () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "app.js");
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  });
});

/** P23-4 local inert catalog for gateway/web tests (FakeOrchestrator). */
function localTestToolCatalog() {
  const names = ["read_file", "write_file", "edit_file", "exec", "search_files", "grep_search", "repo_tree", "repo_map", "update_plan", "ask_user", "env_snapshot", "discover_commands", "tool_lookup", "echo"];
  const mk = (name: string) => ({
    name,
    description: `stub ${name}`,
    inputSchema: ({} as never),
    risk: "readonly" as const,
    metadata: { name, version: "1.0.0", sideEffect: false, network: false, filesystem: false, process: false, interactive: false },
    execute: async () => ({ status: "success" as const, output: "" }),
  });
  return {
    get: (name: string) => (names.includes(name) ? mk(name) : undefined),
    list: () => names.map(mk),
    specs: () => names.map((name) => ({ name, description: `stub ${name}`, inputSchema: {} as never })),
  };
}

describe("Web shutdown completion", () => {
  it.each([true, false])("stops accepting connections before awaiting a service, failure=%s", async fail => {
    const h = await makeHarness();
    let release!: () => void, started!: () => void;
    const closing = new Promise<void>(done => { started = done; });
    const wait = new Promise<void>(done => { release = done; });
    const error = new Error("fixture close failure");
    const web = new WebServer({ ...h, host: "127.0.0.1", port: 0, deepseekServices: [
      { endpoints: ["test"], async call() {}, async close() { started(); await wait; if (fail) throw error; } },
    ] });
    const { port } = await web.start();
    const { createConnection } = await import("node:net");
    const accepts = () => new Promise<boolean>((resolve, reject) => {
      const probe = createConnection({ host: "127.0.0.1", port });
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", (e: NodeJS.ErrnoException) => e.code === "ECONNREFUSED" ? resolve(false) : reject(e));
    });
    const stopped = web.stop().then(() => undefined, e => e);
    try {
      await closing;
      const during = await accepts();
      release();
      expect(await stopped).toBe(fail ? error : undefined);
      const after = await accepts();
      expect({ during, after }).toEqual({ during: false, after: false });
    } finally {
      release();
      await stopped;
      // A failing implementation may still hold the actual listener.
      (web as unknown as { server?: import("node:http").Server }).server?.close();
    }
  });
});
