import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newEventId, newSessionId, type AgentEvent } from "@ar/contracts";
import { DesktopClient } from "./desktop-client.js";
import { FakeChannel } from "./fakes/fake-channel.js";
import { Gateway, type GatewayDeps } from "./gateway.js";
import { InMemoryTransport } from "./transport.js";

const sessionId = newSessionId();
function limit(sequence: number): AgentEvent {
  return { id: newEventId(), sessionId, sequence, timestamp: 1, type: "run.limit_reached",
    payload: { limit: "calls", used: sequence } };
}
function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("gateway delivery", () => {
  async function start(rows: AgentEvent[], wait?: Promise<void>) {
    const channel = new FakeChannel();
    const list = vi.fn(async (_id, { afterSequence = -1 }) => {
      await wait;
      return rows.filter(e => e.sequence > afterSequence);
    });
    const gateway = new Gateway({
      channels: [channel], pollDelayMs: 10,
      restoredBindings: [{ sessionId, from: "sender", channelId: channel.id }],
      sessionService: { resume: async () => {} }, events: { list },
    } as unknown as GatewayDeps);
    await gateway.start();
    return { gateway, channel, list };
  }

  it("delivers sequence zero once on a restored session", async () => {
    const { gateway, channel } = await start([limit(0), limit(1)]);
    try {
      await vi.advanceTimersByTimeAsync(30);
      expect(channel.sent.map(item => item.payload)).toEqual(["[limit] calls: 0", "[limit] calls: 1"]);
    } finally { await gateway.stop(); }
  });

  it("keeps just one read in flight when the store is slower than the poll interval", async () => {
    const block = gate();
    const { gateway, channel, list } = await start([limit(1)], block.ready);
    try {
      await vi.advanceTimersByTimeAsync(50);
      block.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(channel.sent).toHaveLength(1);
      expect(list).toHaveBeenCalledTimes(1);
    } finally { block.release(); await gateway.stop(); }
  });

  it("does not deliver an old result after stop, even during a restart", async () => {
    const block = gate();
    const { gateway, channel } = await start([limit(1)], block.ready);
    try {
      await vi.advanceTimersByTimeAsync(10);
      await gateway.stop();
      await gateway.start();
      block.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(channel.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(10);
      expect(channel.sent).toHaveLength(1);
    } finally { block.release(); await gateway.stop(); }
  });

  it("retries only the unsent suffix after a mid-batch failure", async () => {
    const { gateway, channel } = await start([limit(1), limit(2), limit(3)]);
    const send = channel.send.bind(channel);
    vi.spyOn(channel, "send").mockImplementationOnce(send).mockRejectedValueOnce(new Error("offline"));
    try {
      await vi.advanceTimersByTimeAsync(30);
      expect(channel.sent.map(item => item.payload)).toEqual(["[limit] calls: 1", "[limit] calls: 2", "[limit] calls: 3"]);
    } finally { await gateway.stop(); }
  });
});

describe("desktop polling", () => {
  function desktop(wait?: Promise<void>) {
    const { client, server } = InMemoryTransport.pair();
    server.connect({ async invoke(method, params) {
      if (method === "session.run") return { status: "completed", toolCalls: 0, iterations: 1 };
      await wait;
      const after = (params as { afterSequence?: number }).afterSequence ?? -1;
      return [limit(0), limit(1), limit(2)].filter(row => row.sequence > after);
    } });
    return new DesktopClient({ transport: client, pollDelayMs: 5000 });
  }

  it("drains sequence zero on a fast run and cancels its losing poll timer", async () => {
    const seen: number[] = [];
    await desktop().run(sessionId, "turn", ev => seen.push(ev.sequence));
    expect(seen).toEqual([0, 1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 0])("stops within the current batch and preserves the explicit cursor %s", async cursor => {
    const abort = new AbortController(), seen: number[] = [];
    const done = desktop().subscribe(sessionId, cursor, event => {
      seen.push(event.sequence);
      abort.abort();
    }, abort.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([cursor === undefined ? 0 : 1]);
    expect(vi.getTimerCount()).toBe(0);
    await done;
  });

  it.each(["request", "delay"])("unsubscribes promptly during a pending %s", async stage => {
    const block = gate(), abort = new AbortController();
    const seen: number[] = [];
    let finished = false;
    const done = desktop(stage === "request" ? block.ready : undefined)
      .subscribe(sessionId, 2, event => seen.push(event.sequence), abort.signal)
      .then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await vi.advanceTimersByTimeAsync(0);
    const immediate = finished;
    block.release();
    await vi.advanceTimersByTimeAsync(5001);
    await done;
    expect(immediate).toBe(true);
    expect(seen).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
