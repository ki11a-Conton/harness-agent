import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newAgentId, newApprovalId, newSessionId, type ApprovalRequest } from "@ar/contracts";
import { DurableApprovalStore, InMemoryApprovalStore, StoreApprovalResolver } from "./approval.js";

let dir: string, file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "approval-life-"));
  file = join(dir, "approval.json");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
function request(): ApprovalRequest {
  return { id: newApprovalId(), sessionId: newSessionId(), agentId: newAgentId(),
    action: "edit", target: "a.ts", reason: "edit", createdAt: 1, expiresAt: 100, scope: "one_call" };
}
describe.each(["memory", "durable"])("%s approval lifecycle", backend => {
  const open = () => backend === "memory" ? new InMemoryApprovalStore(() => 2)
    : new DurableApprovalStore(file, { now: () => 2 });
  it("prevents a decided id from being reused and breaking the next restart", async () => {
    const q = request(), store = open();
    store.create(q);
    store.resolve(q.id, "deny");
    const durable = backend === "durable";
    const before = durable && await readFile(file);
    expect(() => (durable ? open() : store).create(q)).toThrow(/already exists/);
    if (durable) {
      expect(await readFile(file)).toEqual(before);
      expect(open().listDecisions()).toEqual(store.listDecisions());
    }
  });

  it("isolates submitted requests, waiter views and history", () => {
    const q = request(), store = open();
    const entry = store.create(q);
    q.target = "other.ts";
    entry.request.target = "wait.ts";
    store.listPending()[0]!.target = "view.ts";
    expect(store.listPending()[0]?.target).toBe("a.ts");
    store.resolve(q.id, "deny");
    store.listDecisions()[0]!.target = "view.ts";
    expect(store.listDecisions()[0]?.target).toBe("a.ts");
  });

  it("gives each waiter an independent copy of the committed decision", async () => {
    const q = request(), store = open();
    const entry = store.create(q);
    const signal = new AbortController().signal;
    const first = entry.wait(signal), second = entry.wait(signal);
    const result = store.resolve(q.id, "deny", "original");
    result.decidedBy = "changed";
    const view = await first;
    expect(view.decidedBy).toBe("original");
    view.decidedBy = "changed again";
    expect((await second).decidedBy).toBe("original");
    expect(store.listDecisions()[0]?.decidedBy).toBe("original");
  });

  it("settles the original request even if caller state changes during cancellation", async () => {
    const q = request(), store = open(), original = q.id;
    const controller = new AbortController();
    const pending = new StoreApprovalResolver(store).resolve(q, controller.signal);
    q.id = newApprovalId();
    controller.abort();
    expect(await pending).toMatchObject({ id: original, value: "cancelled" });
    expect(store.listPending()).toEqual([]);
    expect(store.listDecisions()).toMatchObject([{ id: original, value: "cancelled" }]);
  });
});

it("uses a single clock sample for the decision and its recorded time", () => {
  let tick = 99;
  const store = new InMemoryApprovalStore(() => ++tick);
  const q = request();
  store.create(q);
  expect(store.resolve(q.id, "deny").decidedAt).toBe(100);
});
