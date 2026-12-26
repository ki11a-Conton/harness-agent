import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "@ar/harness";
import { ScriptedModelProvider } from "@ar/model";
import type { SessionId } from "@ar/contracts";
import { createDeepseekComposition } from "./composition.js";
import { allocateAvailableLeaseFixture } from "./test-support/lease-fixture.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const signal = () => new AbortController().signal;
async function fixture(dataStore: "jsonl" | "sqlite" = "jsonl") {
  return allocateAvailableLeaseFixture(async () => {
    const root = await mkdtemp(join(tmpdir(), "ar-plan-approval-")); cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 8 }));
    const cwd = join(root, "work"), dataDir = join(root, "data"); await mkdir(cwd);
    const provider = new ScriptedModelProvider([ScriptedModelProvider.text("Plan: create approved.txt, then inspect its contents."),
      ScriptedModelProvider.toolCall("write_file", { path: "approved.txt", content: "approved change" }), ScriptedModelProvider.text("Implemented the plan.")]);
    const config = { cwd, dataDir, dataStore, profile: "test" as const, modelProvider: provider, model: { providerId: provider.id, modelId: "test" } };
    const base = await createHarness(config);
    cleanup.push(() => base.close());
    const composition = await createDeepseekComposition(base, dataDir); cleanup.push(() => composition.close());
    const { sessionId } = await composition.sessions.call("session/create", { request: {} }, signal()) as { sessionId: SessionId };
    const command = (line: string) => composition.activity.call("commands/execute", { agentId: sessionId, line, submittedAttachments: [] }, signal());
    await command("/plan on");
    const owner = await composition.owners.ownerOf(sessionId), nativeId = composition.owners.nativeSessionId(sessionId);
    const actor = await owner.sessions.load(nativeId), turn = await actor.createTurn({ sessionId: nativeId, text: "Prepare the implementation plan." });
    expect((await actor.runTurn(turn.id)).status).toBe("completed");
    await expect.poll(async () => (await composition.controls.read(sessionId)).plan.status, { timeout: 10000 }).toBe("review");
    const plan = (await composition.controls.read(sessionId)).plan;
    return { root, cwd, dataDir, base, config, composition, sessionId, provider, command, plan };
  }, cleanup);
}

describe("plan approval consumes only an explicit complete command", () => {
  it.each([
    ["misspelled verb", (revision: number) => `approve-now ${revision}`],
    ["trailing words", (revision: number) => `approve ${revision} later`],
    ["hexadecimal revision", (revision: number) => `approve 0x${revision.toString(16)}`],
    ["exponent revision", (revision: number) => `approve ${revision}e0`],
    ["fractional spelling", (revision: number) => `approve ${revision}.0`],
  ] as const)("rejects %s without approving or dispatching work", async (_name, argument) => {
    const f = await fixture();
    await expect(f.command(`/plan ${argument(f.plan.revision)}`)).rejects.toMatchObject({ code: "plan/invalid" });
    expect((await f.composition.controls.read(f.sessionId)).plan).toEqual(f.plan);
    expect(await f.composition.harness.inbox.listAll(f.sessionId)).toHaveLength(0);
    expect(f.provider.calls).toHaveLength(1);
    await expect(readFile(join(f.cwd, "approved.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([["off", "jsonl"], ["on", "sqlite"]] as const)("does not dispatch an obsolete approval after /plan %s wins admission (%s)", async (replacement, dataStore) => {
    const f = await fixture(dataStore), line = `/plan approve ${f.plan.revision}`;
    const original = f.composition.sessions.call.bind(f.composition.sessions);
    let reached!: () => void, release!: () => void;
    const submitting = new Promise<void>(done => { reached = done; });
    const held = new Promise<void>(done => { release = done; });
    const spy = vi.spyOn(f.composition.sessions, "call").mockImplementation(async (endpoint, args, abort) => {
      const request = args.request as { requestId?: string } | undefined;
      if (endpoint === "session/prompt" && request?.requestId?.startsWith("plan-")) {
        reached(); await held;
      }
      return original(endpoint, args, abort);
    });
    const approving = f.command(line).then(value => ({ accepted: true, value }), error => ({ accepted: false, error }));
    let requestId!: string;
    const text = `I approve this plan. Implement it and verify the result:\n${f.plan.content}`;
    try {
      await Promise.race([submitting, approving.then(() => { throw new Error("Expected the committed approval before its prompt admission"); })]);
      const approved = (await f.composition.controls.read(f.sessionId)).plan;
      expect(approved).toMatchObject({ status: "approved", revision: f.plan.revision + 1, admitted: false });
      requestId = approved.requestId!;
      const send = (sessionId: string, body: string, mode: "queue" | "steer" = "queue") => original("session/prompt", { request: {
        sessionId, requestId, mode, content: [{ type: "text", text: body }],
      } }, signal());
      // A genuine reserved ID doesn't authorize any other content, mode, or
      // owner. Those requests reach the real admission service, not a stub.
      await expect(send(f.sessionId, "Substitute different implementation work")).rejects.toMatchObject({ code: "plan/dispatch-conflict" });
      await expect(send(f.sessionId, text, "steer")).rejects.toMatchObject({ code: "plan/dispatch-conflict" });
      const foreign = await original("session/create", { request: {} }, signal()) as { sessionId: SessionId };
      await expect(send(foreign.sessionId, text)).rejects.toMatchObject({ code: "plan/stale-dispatch" });
      expect(await f.composition.harness.inbox.listAll(foreign.sessionId)).toHaveLength(0);
      expect(await f.composition.harness.inbox.listAll(f.sessionId)).toHaveLength(0);
      expect((await f.composition.sessions.metadata.read(f.sessionId)).requests[requestId]).toBeUndefined();
      expect(await f.command(`/plan ${replacement}`)).toMatchObject({ result: { kind: "success" } });
      expect((await f.composition.controls.read(f.sessionId)).plan).toEqual({ status: replacement === "on" ? "draft" : "off", revision: f.plan.revision + 2 });
    } finally { release(); spy.mockRestore(); }
    const result = await approving;
    if (result.accepted) {
      // Capture the actual stale execution on the unpatched implementation,
      // rather than failing only on a rejected vs resolved promise.
      await expect.poll(async () => (await f.composition.harness.inbox.listAll(f.sessionId)).map(row => row.status), { timeout: 15000 }).toEqual(["consumed"]);
      if (replacement === "off") expect(await readFile(join(f.cwd, "approved.txt"), "utf8")).toBe("approved change");
    }
    expect(result).toMatchObject({ accepted: false, error: { code: "plan/stale-dispatch" } });
    expect(await f.composition.harness.inbox.listAll(f.sessionId)).toHaveLength(0);
    expect(f.provider.calls).toHaveLength(1);
    await expect(readFile(join(f.cwd, "approved.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    const expectedPlan = { status: replacement === "on" ? "draft" : "off", revision: f.plan.revision + 2 };
    expect((await f.composition.controls.read(f.sessionId)).plan).toEqual(expectedPlan);
    await f.composition.close(); await f.base.close();
    const reopened = await createHarness(f.config); cleanup.push(() => reopened.close());
    const current = await createDeepseekComposition(reopened, f.dataDir); cleanup.push(() => current.close());
    const send = (id: string, content: string) => current.sessions.call("session/prompt", { request: {
      sessionId: f.sessionId, requestId: id, mode: "queue", content: [{ type: "text", text: content }],
    } }, signal());
    expect((await current.controls.read(f.sessionId)).plan).toEqual(expectedPlan);
    await expect(send(requestId, text)).rejects.toMatchObject({ code: "plan/stale-dispatch" });
    expect((await current.sessions.metadata.read(f.sessionId)).requests[requestId]).toBeUndefined();
    expect(await current.harness.inbox.listAll(f.sessionId)).toHaveLength(0);
    expect(f.provider.calls).toHaveLength(1);
    if (replacement === "off") {
      // Turning plan mode off is not a global refusal of ordinary new work.
      // The exact reserved namespace alone is guarded.
      await expect(send("plan-manual-human", "Please implement this as a new manual task")).resolves.toEqual({ accepted: true });
      await expect.poll(async () => (await current.harness.inbox.listAll(f.sessionId)).map(row => row.status), { timeout: 15000 }).toEqual(["consumed"]);
      expect(await readFile(join(f.cwd, "approved.txt"), "utf8")).toBe("approved change");
      expect(f.provider.calls).toHaveLength(3);
    }
  });

  it("accepts the exact decimal revision and idempotent retry, then executes one real write", async () => {
    const f = await fixture(), line = `/plan approve ${f.plan.revision}`;
    expect(await f.command(line)).toMatchObject({ result: { kind: "success" } });
    expect(await f.command(line)).toMatchObject({ result: { kind: "success" } });
    await expect.poll(async () => (await f.composition.harness.inbox.listAll(f.sessionId)).map(row => row.status), { timeout: 15000 }).toEqual(["consumed"]);
    expect(await readFile(join(f.cwd, "approved.txt"), "utf8")).toBe("approved change");
    expect((await f.composition.harness.events.list(f.sessionId)).filter(event => event.type === "tool.requested" && event.payload.name === "write_file")).toHaveLength(1);
    expect(f.provider.calls).toHaveLength(3);
    const approval = (await f.composition.controls.read(f.sessionId)).plan;
    const admitted = await f.composition.harness.inbox.listAll(f.sessionId);
    await f.command("/plan off");
    // A lost response retry of an already admitted receipt only acknowledges
    // that exact earlier execution. It must not be blocked or submit anew.
    await expect(f.composition.sessions.call("session/prompt", { request: {
      sessionId: f.sessionId, requestId: approval.requestId!, mode: "queue",
      content: [{ type: "text", text: `I approve this plan. Implement it and verify the result:\n${approval.content}` }],
    } }, signal())).resolves.toEqual({ accepted: true });
    expect(await f.composition.harness.inbox.listAll(f.sessionId)).toEqual(admitted);
    expect(f.provider.calls).toHaveLength(3);
  });
});
