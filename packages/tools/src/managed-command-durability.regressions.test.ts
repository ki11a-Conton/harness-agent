import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import {
  newAgentId, newSessionId, newToolCallId, newTurnId,
  type ToolExecutionContext, type ToolResult,
} from "@ar/contracts";
import { ManagedCommands, ManagedCommandOrchestrator, type ManagedCommandRecord } from "./managed-commands.js";
import { ProcessExecutor } from "./process/executor.js";
import { ToolRegistry } from "./registry.js";
import { createProductionTools } from "./production-tools.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release };
}

async function fixture(options: { rejectTerminal?: boolean; suspendAdmission?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "managed-durability-")));
  const cwd = join(root, "owner"), other = join(root, "other");
  await Promise.all([mkdir(cwd), mkdir(other)]);
  const owner = new AbortController();
  const context: ToolExecutionContext = {
    cwd, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal: owner.signal,
    permissions: { rules: [], defaultEffect: "allow" },
    sandboxPolicy: {
      filesystem: { mode: "workspace-write", allowedPaths: [root] },
      network: { mode: "deny" }, process: { timeoutMs: 5000, maxOutputBytes: 65536 },
    },
  };
  const admission = gate(), terminal = gate(), terminalEntered = gate();
  let saves = 0;
  const manager = new ManagedCommands({
    resolveAuthority: async () => ({ signal: owner.signal, deadlineAt: Date.now() + 15000 }),
    maxJobMs: options.suspendAdmission ? 25 : 5000,
    save: async (records) => {
      if (++saves === 1 && options.suspendAdmission) await admission.pending;
      if (saves === 2) {
        terminalEntered.release();
        await terminal.pending;
        if (options.rejectTerminal) throw new Error("controlled terminal journal rejection");
      }
      await writeFile(join(root, "journal.json"), JSON.stringify(records));
    },
  });
  cleanups.push(async () => {
    admission.release(); terminal.release(); owner.abort();
    await manager.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const registry = new ToolRegistry();
  for (const tool of createProductionTools({ networkMode: "deny", availableTools: () => [] })) registry.register(tool);
  const pollEntered = gate(), cancelEntered = gate();
  for (const tool of manager.tools()) {
    if (tool.name !== "exec_poll" && tool.name !== "exec_cancel") registry.register(tool);
    else registry.register({ ...tool, execute: async (args, ctx) => {
      const result = tool.execute(args, ctx);
      (tool.name === "exec_poll" ? pollEntered : cancelEntered).release();
      return result;
    } });
  }
  const orchestrator = new ManagedCommandOrchestrator({ registry, workspaceRoot: root }, manager);
  const call = async (name: string, args: Record<string, unknown>, ctx = context): Promise<ToolResult<any>> => {
    const id = newToolCallId();
    return orchestrator.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId, call: { id, name, args } }, ctx);
  };
  const start = (code: string) => call("exec_start", { command: process.execPath, args: ["-e", code], yieldMs: 0 });
  const poll = (jobId: string) => call("exec_poll", { jobId, waitMs: 0 });
  const journal = async (): Promise<ManagedCommandRecord[]> => JSON.parse(await readFile(join(root, "journal.json"), "utf8"));
  let delegateCalls = 0;
  const verifier = manager.verifier({ verify: async () => {
    delegateCalls++;
    return { level: 1, passed: true, checks: [], evidence: [], startedAt: Date.now(), completedAt: Date.now() };
  } });
  const verify = () => verifier.verify({ id: "durability", goal: "actual command settled" }, {
    sessionId: context.sessionId, turnId: context.turnId!, cwd, changedPaths: [], transcript: "", runStartedAt: Date.now(),
  });
  // Await the actual journal boundary under the runner's existing test timeout;
  // process startup speed is not part of this durability assertion.
  const terminalSave = () => terminalEntered.pending;
  const settled = async (jobId: string): Promise<ToolResult<any>> => {
    for (let i = 0; i < 100; i++) {
      const result = await poll(jobId);
      if (result.output?.state !== "running") return result;
      await delay(10);
    }
    throw new Error("managed command did not settle");
  };
  return { root, cwd, context, other, manager, call, start, poll, journal, verify, terminalSave, settled,
    owner, pollEntered, cancelEntered, admission, terminal, delegateCalls: () => delegateCalls };
}

it.each([0, 7])("does not publish exit %i or release workspace/verification before terminal journaling", async (exitCode) => {
  const f = await fixture();
  const start = await f.start(`process.stdout.write('ACTUAL_FINISHED');process.exitCode=${exitCode}`);
  const id = start.output.jobId;
  await f.terminalSave();
  expect((await f.journal())[0]?.state).toBe("running");
  const pending = await f.poll(id);
  expect(pending.output).toMatchObject({ state: "running", exitCode: null, commandStatus: null });
  expect((await f.call("exec_jobs", {})).output.jobs[0]?.state).toBe("running");
  expect((await f.call("write_file", { path: "too-early", content: "bad" })).status).toBe("denied");
  expect((await f.verify()).passed).toBe(false);
  expect(f.delegateCalls()).toBe(0);
  const otherContext = { ...f.context, cwd: f.other, sessionId: newSessionId(), turnId: newTurnId() };
  expect((await f.call("write_file", { path: "independent", content: "allowed" }, otherContext)).status).toBe("success");
  f.terminal.release();
  const end = await f.settled(id);
  expect(end.output).toMatchObject({ state: exitCode === 0 ? "succeeded" : "failed", exitCode });
  expect((await f.journal())[0]?.state).toBe(end.output.state);
  expect((await f.call("write_file", { path: "after-confirmation", content: "allowed" })).status).toBe("success");
  expect((await f.verify()).passed).toBe(exitCode === 0);
});

it("keeps a rejected terminal journal unknown without an earlier successful observation", async () => {
  const f = await fixture({ rejectTerminal: true });
  const id = (await f.start("process.stdout.write('ACTUAL_FINISHED')")).output.jobId;
  await f.terminalSave();
  expect((await f.poll(id)).output.state).toBe("running");
  expect((await f.verify()).passed).toBe(false);
  f.terminal.release();
  const end = await f.settled(id);
  expect(end.status).toBe("failed");
  expect(end.output.state).toBe("unknown");
  expect(end.error?.code).toBe("PERSISTENCE_ERROR");
  expect((await f.call("write_file", { path: "unreconciled", content: "bad" })).status).toBe("denied");
  expect((await f.verify()).passed).toBe(false);
  expect(f.delegateCalls()).toBe(0);
  await expect(f.manager.close()).rejects.toThrow("reconciliation required");
});

it("does not acknowledge explicit cancellation or release its barrier before the cancellation journal", async () => {
  const f = await fixture();
  // Force the real empty-file window between creating a marker and writing its
  // readiness bytes. The child cannot finish the marker until the observer
  // has actually seen the empty file, independent of process scheduling.
  const id = (await f.start(`
    const fs = require('node:fs');
    fs.writeFileSync('started', '');
    const publish = setInterval(() => {
      if (!fs.existsSync('publish-started')) return;
      clearInterval(publish);
      fs.writeFileSync('started', '1');
    }, 10);
    setInterval(() => {}, 1000);
  `)).output.jobId;
  let observedEmpty = false;
  await expect.poll(async () => {
    const marker = await readFile(join(f.cwd, "started"), "utf8").catch(() => null);
    if (marker === "" && !observedEmpty) {
      observedEmpty = true;
      await writeFile(join(f.cwd, "publish-started"), "1");
    }
    return marker;
  }, { timeout: 4000, interval: 10 }).toBe("1");
  expect(observedEmpty).toBe(true);
  expect(await readFile(join(f.cwd, "started"), "utf8")).toBe("1");
  let acknowledged = false;
  const cancelling = f.call("exec_cancel", { jobId: id }).then((result) => { acknowledged = true; return result; });
  await f.terminalSave();
  expect(acknowledged).toBe(false);
  expect((await f.call("exec_jobs", {})).output.jobs[0]?.state).toBe("running");
  expect((await f.call("write_file", { path: "too-early", content: "bad" })).status).toBe("denied");
  expect((await f.verify()).passed).toBe(false);
  expect(f.delegateCalls()).toBe(0);
  f.terminal.release();
  expect((await cancelling).output.state).toBe("cancelled");
  expect((await f.journal())[0]?.state).toBe("cancelled");
  expect((await f.verify()).passed).toBe(true);
});

it("journals a deadline exhausted during admission before releasing the workspace", async () => {
  const f = await fixture({ suspendAdmission: true });
  const id = (await f.start("require('node:fs').writeFileSync('must-not-spawn','bad')")).output.jobId;
  await delay(40);
  f.admission.release();
  await f.terminalSave();
  expect((await f.poll(id)).output.state).toBe("running");
  expect((await f.call("write_file", { path: "too-early", content: "bad" })).status).toBe("denied");
  f.terminal.release();
  expect((await f.settled(id)).output.state).toBe("timed_out");
  expect((await f.journal())[0]?.state).toBe("timed_out");
  expect(await readFile(join(f.cwd, "must-not-spawn")).catch(() => null)).toBe(null);
});

it("an interrupted poll preserves its token and undelivered output for the next call", async () => {
  const f = await fixture();
  const start = await f.start("process.stdout.write('RETAIN_中文')");
  const jobId = start.output.jobId;
  await f.terminalSave();
  const poll = new AbortController();
  const pending = f.call("exec_poll", { jobId, waitMs: 1500, pollToken: 0 }, { ...f.context, signal: poll.signal });
  await f.pollEntered.pending;
  poll.abort();
  // Cancel only the observation. The journal and command are independently owned.
  const interrupted = await pending;
  expect(interrupted.status).toBe("cancelled");
  expect(interrupted.output).toBeUndefined();
  const jobs = await f.call("exec_jobs", {});
  expect(jobs.output.jobs[0]).toMatchObject({ pollToken: 0, nextCursor: 0 });
  f.terminal.release();
  const result = await f.call("exec_poll", { jobId, waitMs: 3000, pollToken: 0 });
  expect(result.output).toMatchObject({ state: "succeeded", pollToken: 1 });
  expect(result.output.chunks.map((chunk: { text: string }) => chunk.text).join("")).toBe("RETAIN_中文");
  expect((await f.poll(jobId)).output.chunks).toEqual([]);
  expect((await f.verify()).passed).toBe(true);
});

it.each(["pending", "settled"])("a late cancel cannot reclassify owner cancellation while the journal is %s", async phase => {
  const f = await fixture();
  const jobId = (await f.start("setInterval(() => {}, 1000)")).output.jobId;
  f.owner.abort();
  await f.terminalSave();
  const ctx = { ...f.context, signal: new AbortController().signal };
  if (phase === "settled") {
    f.terminal.release();
    expect((await f.call("exec_poll", { jobId, waitMs: 1000 }, ctx)).output.state).toBe("cancelled");
  }
  expect((await f.verify()).passed).toBe(false);
  const cancel = f.call("exec_cancel", { jobId }, ctx);
  await f.cancelEntered.pending;
  f.terminal.release();
  expect((await cancel).output.state).toBe("cancelled");
  expect((await f.journal())[0]?.state).toBe("cancelled");
  expect((await f.verify()).passed).toBe(false);
  expect(f.delegateCalls()).toBe(0);
});

it.each(["process-tree termination failed", "descendants still running"])("unconfirmed cleanup respects the terminal journal for %s", async error => {
  const f = await fixture();
  const outcome = {
    status: "error" as const, exitCode: null, stdout: "", stderr: "", truncated: false,
    durationMs: 1, error, cleanupFailed: true as const,
  };
  const run = vi.spyOn(ProcessExecutor.prototype, "runArgv").mockResolvedValueOnce(outcome);
  try {
    const id = (await f.start("process.exit(0)")).output.jobId;
    await f.terminalSave();
    expect(await f.poll(id)).toMatchObject({ status: "success", output: { state: "running" } });
    expect((await f.verify()).passed).toBe(false);
    f.terminal.release();
    expect(await f.settled(id)).toMatchObject({ status: "failed", output: { state: "unknown" } });
    expect((await f.call("write_file", { path: "blocked", content: "bad" })).status).toBe("denied");
    expect((await f.verify()).passed).toBe(false);
    await expect(f.manager.close()).rejects.toThrow("reconciliation required");
  } finally {
    run.mockRestore();
  }
});

it("an interrupted cancel waits for cleanup without consuming the next observation", async () => {
  const f = await fixture();
  const jobId = (await f.start("setInterval(() => {}, 1000)")).output.jobId;
  const controller = new AbortController();
  let returned = false;
  const pending = f.call("exec_cancel", { jobId }, { ...f.context, signal: controller.signal })
    .then(result => { returned = true; return result; });
  await f.cancelEntered.pending;
  await f.terminalSave();
  controller.abort();
  expect((await f.verify()).passed).toBe(false);
  expect(returned).toBe(false);
  f.terminal.release();
  expect((await pending).status).toBe("cancelled");
  const retry = await f.call("exec_poll", { jobId, pollToken: 0 });
  expect(retry.output).toMatchObject({ state: "cancelled", pollToken: 1 });
  expect((await f.verify()).passed).toBe(true);
});
