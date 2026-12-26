import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assertToolProtocol, type Session, type Turn } from "@ar/contracts";
import { RuntimeKilledError } from "@ar/core";
import { ScriptedModelProvider } from "@ar/model";
import { createHarness } from "./create-harness.js";
import type { HarnessConfig } from "./config.js";

const command = process.execPath;
const marker = "verification-effect.txt";
const spec = (exitCode: number) => ({ kind: "command" as const, command,
  args: ["-e", `require("node:fs").appendFileSync("${marker}", "check\\n"); process.exitCode = ${exitCode}`] });

function config(cwd: string, dataStore: "jsonl" | "sqlite", provider: ScriptedModelProvider, exitCode: number, maxIterationsPerTurn = 4): HarnessConfig {
  return { cwd, dataDir: join(cwd, "state"), dataStore, profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "scripted-model" }, maxIterationsPerTurn,
    limits: { maxToolCalls: 1 }, task: { id: "process-ledger", goal: "Run the actual check and account for its effects",
      verification: [spec(exitCode), { kind: "artifact", path: "missing-required.txt" }] },
  };
}

describe.each(["jsonl", "sqlite"] as const)("verification command accounting (%s)", dataStore => {
  it("retains successful verification processes in the failure ledger without spending model tool budget", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "verification-ledger-"));
    const provider = new ScriptedModelProvider(Array.from({ length: 3 }, () => ScriptedModelProvider.text("Ready for the check.")));
    const h = await createHarness({ ...config(cwd, dataStore, provider, 0), limits: { maxToolCalls: 0 } });
    try {
      const session = await h.runtime.createSession({ cwd, agent: h.agents[0]! });
      const turn = await h.runtime.startTurn(session.id, "Verify the current task.");
      const outcome = await h.runtime.runTurn(session.id, turn.id, new AbortController().signal);
      expect(await readFile(join(cwd, marker), "utf8")).toBe("check\n".repeat(3));
      expect(outcome).toMatchObject({ status: "failed", statusDetail: "failed_with_effects", terminationReason: "verification_failed", toolCalls: 0 });
      expect(outcome.state?.commandsRun).toEqual([command, command, command]);
      const checkpoint = (await h.checkpointStore!.loadLatest(session.id))!;
      expect(checkpoint.toolLedger.map(row => [row.tool, row.status, row.sideEffect, row.purpose])).toEqual(Array.from({ length: 3 }, () => ["exec", "success", true, "verification"]));
      expect(checkpoint.budgetUsage?.run?.usedToolCalls).toBe(0);
      expect(checkpoint.toolCallsExecuted).toBe(0);
      const events = await h.events.list(session.id);
      expect(events.filter(event => event.type === "tool.requested")).toHaveLength(0);
      expect(events.filter(event => event.type === "verification.command_requested").map(e => e.payload.toolCallId)).toEqual(checkpoint.toolLedger.map(row => row.toolCallId));
      for (const row of checkpoint.toolLedger) {
        const admission = events.find(e => e.type === "verification.command_requested" && e.payload.toolCallId === row.toolCallId)!;
        const started = events.find(e => e.type === "tool.started" && e.payload.toolCallId === row.toolCallId)!;
        expect(admission.sequence).toBeLessThan(started.sequence);
      }
      assertToolProtocol(await h.store.listMessages(session.id));
    } finally { await h.close(); await rm(cwd, { recursive: true, force: true }); }
  });

  it("approval refusals are recorded as blocked and cannot execute the verification command", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "verification-approval-"));
    const provider = new ScriptedModelProvider(Array.from({ length: 3 }, () => ScriptedModelProvider.text("Ready.")));
    const h = await createHarness({ ...config(cwd, dataStore, provider, 0), limits: { maxToolCalls: 0 } });
    const append = h.events.append.bind(h.events);
    const observer = vi.spyOn(h.events, "append").mockImplementation(async event => {
      const persisted = await append(event);
      if (event.type === "approval.created") for (const pending of h.approvalStore.listPending(event.sessionId)) h.approvalStore.resolve(pending.id, "deny", "fixture");
      return persisted;
    });
    try {
      const agent = { ...h.agents[0]!, permissions: { rules: [], defaultEffect: "ask" as const } };
      const session = await h.runtime.createSession({ cwd, agent });
      const turn = await h.runtime.startTurn(session.id, "Verify only with approval.");
      const outcome = await h.runtime.runTurn(session.id, turn.id, new AbortController().signal);
      expect(outcome).toMatchObject({ status: "failed", statusDetail: "blocked", terminationReason: "verification_failed", toolCalls: 0 });
      await expect(readFile(join(cwd, marker))).rejects.toMatchObject({ code: "ENOENT" });
      const checkpoint = (await h.checkpointStore!.loadLatest(session.id))!;
      expect(checkpoint.toolLedger).toHaveLength(3);
      expect(checkpoint.toolLedger.every(row => row.status === "denied" && row.purpose === "verification")).toBe(true);
      expect(checkpoint.budgetUsage?.run?.usedToolCalls).toBe(0);
      const events = await h.events.list(session.id);
      expect(events.filter(e => e.type === "approval.resolved").map(e => e.payload.value)).toEqual(["deny", "deny", "deny"]);
      expect(events.filter(e => e.type === "tool.started")).toHaveLength(0);
      assertToolProtocol(await h.store.listMessages(session.id));
    } finally { observer.mockRestore(); await h.close(); await rm(cwd, { recursive: true, force: true }); }
  }, 20_000);

  it.each([
    { exitCode: 0, boundary: "tail" }, { exitCode: 7, boundary: "tail" },
    { exitCode: 7, boundary: "checkpoint" }, { exitCode: 7, boundary: "checkpoint-missing-receipt" },
    { exitCode: 7, boundary: "legacy-tail" },
  ] as const)("reconciles verification exit=$exitCode from $boundary after recovery", async ({ exitCode, boundary }) => {
    const cwd = await mkdtemp(join(tmpdir(), "verification-crash-"));
    let first: Awaited<ReturnType<typeof createHarness>> | undefined;
    let reopened: Awaited<ReturnType<typeof createHarness>> | undefined;
    try {
      const provider = new ScriptedModelProvider([
        ScriptedModelProvider.toolCall("write_file", { path: "original.txt", content: "original\n" }),
        ScriptedModelProvider.text("Ready."),
      ]);
      first = await createHarness(config(cwd, dataStore, provider, exitCode, exitCode === 0 ? 2 : 3));
      let session!: Session, turn!: Turn;
      const append = first.events.append.bind(first.events);
      const crashed = vi.spyOn(first.events, "append").mockImplementation(async event => {
        // This fixture models the old admission-less journal, not an actual
        // append failure: the command's real intent/started/result records and
        // private synthetic assistant message still exist.
        if (boundary === "legacy-tail" && event.type === "verification.command_requested") return event;
        const persisted = await append(event);
        if (!boundary.startsWith("checkpoint") && event.type === "verification.failed") throw new RuntimeKilledError("verification.started", "lost host just before verification checkpoint");
        return persisted;
      });
      if (boundary === "checkpoint-missing-receipt") {
        // Execute the real process, then lose its structured exit receipt.
        // The verifier sees an unknown failed process despite its actual write.
        const execute = first.orchestrator.executeBound.bind(first.orchestrator);
        first.orchestrator.executeBound = async (request, context) => {
          const result = await execute(request, context);
          if (request.call.name === "exec" && result.status === "failed") {
            const { output: _lost, ...unknown } = result;
            return unknown;
          }
          return result;
        };
      }
      if (boundary.startsWith("checkpoint")) {
        let modelCalls = 0;
        (first.runtime as unknown as { failpoint: (point: string) => void }).failpoint = point => {
          if (point === "model.next_call" && ++modelCalls === 3) throw new RuntimeKilledError("model.next_call");
        };
      }
      try {
        session = await first.runtime.createSession({ cwd, agent: first.agents[0]! });
        turn = await first.runtime.startTurn(session.id, "Write once and verify.");
        await expect(first.runtime.runTurn(session.id, turn.id, new AbortController().signal)).rejects.toMatchObject({ name: "RuntimeKilledError" });
        expect(await readFile(join(cwd, marker), "utf8")).toBe("check\n");
        const checkpoint = (await first.checkpointStore!.loadLatest(session.id))!;
        expect(checkpoint.reason).toBe(boundary.startsWith("checkpoint") ? "verification:failed" : "tool:completed:write_file");
        expect(checkpoint.budgetUsage?.run?.usedToolCalls).toBe(1);
      } finally { crashed.mockRestore(); await first.close(); first = undefined; }
      const retry = new ScriptedModelProvider([ScriptedModelProvider.text("Must not run another verification process.")]);
      reopened = await createHarness(config(cwd, dataStore, retry, exitCode, exitCode === 0 ? 2 : 3));
      if (boundary === "checkpoint") {
        // A real, durable nonzero test exit is an ordinary failed verification
        // observation. Resume the model's repair loop, not an unknown process.
        const outcome = await reopened.runtime.runTurn(session.id, turn.id, new AbortController().signal);
        expect(outcome).toMatchObject({ status: "failed", toolCalls: 1, statusDetail: "failed_with_effects" });
        expect(outcome.state?.commandsRun).toEqual([command, command]);
        expect(outcome.state?.failures).toHaveLength(2);
        expect(retry.calls).toHaveLength(1);
        expect(await readFile(join(cwd, marker), "utf8")).toBe("check\ncheck\n");
      } else if (exitCode === 0) {
        const outcome = await reopened.runtime.runTurn(session.id, turn.id, new AbortController().signal);
        expect(outcome).toMatchObject({ status: "failed", toolCalls: 1, statusDetail: "failed_with_effects" });
        expect(outcome.state?.commandsRun).toEqual([command]);
      } else {
        await expect(reopened.runtime.runTurn(session.id, turn.id, new AbortController().signal)).rejects.toMatchObject({ info: { code: "RESUME_FAILED" } });
        expect((await reopened.events.list(session.id)).filter(event => event.type === "retry.reconciliation")).toMatchObject([
          { payload: { tool: "exec", decision: "never_auto", sideEffect: true } },
        ]);
        // Public resume would create a fresh turn whose completion gate can
        // automatically repeat the same process, even without a model tool call.
        await expect(reopened.runtime.resumeTurn(session.id, new AbortController().signal)).rejects.toMatchObject({ info: { code: "RESUME_FAILED" } });
        expect((await reopened.store.listTurns(session.id)).map(item => item.id)).toEqual([turn.id]);
      }
      if (boundary !== "checkpoint") {
        expect(retry.calls).toHaveLength(0);
        expect(await readFile(join(cwd, marker), "utf8")).toBe("check\n");
      }
      expect(await readFile(join(cwd, "original.txt"), "utf8")).toBe("original\n");
      expect((await reopened.events.list(session.id)).filter(event => event.type === "turn.completed")).toHaveLength(0);
      assertToolProtocol(await reopened.store.listMessages(session.id));
    } finally { await first?.close(); await reopened?.close(); await rm(cwd, { recursive: true, force: true }); }
  });
});
