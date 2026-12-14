import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_BARRIER_URL_FILE, CHECK_FIXTURE_SOURCE, createCheckReadBarrier } from "./check-read-barrier.mjs";
import { observeReadOverlap } from "./observe-read-overlap.mjs";
import { ProcessExecutor } from "../../../packages/tools/dist/process/executor.js";
import { createHarness } from "../../../packages/harness/dist/index.js";
import { ScriptedModelProvider } from "../../../packages/model/dist/index.js";

function readEvents(sourcePath, sessionId = "session", turnId = "turn") {
  const at = Date.now();
  return [
    { type: "tool.started", sessionId, turnId, timestamp: at, sequence: 1, payload: { tool: "read_file", toolCallId: "read" } },
    { type: "tool.completed", sessionId, turnId, timestamp: at, sequence: 2, payload: { tool: "read_file", toolCallId: "read", status: "success", evidence: [{ type: "file", source: sourcePath, timestamp: at }] } },
  ];
}
async function jsonLines(cwd, file) {
  return (await readFile(join(cwd, file), "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
}

test("a gate requires the actual successful source read with its original call/session/turn", async () => {
  const sourcePath = "/fixture/source.cjs", owner = { sessionId: "session", turnId: "turn" };
  const gate = await createCheckReadBarrier({ sourcePath });
  try {
    for (const events of [
      [{ type: "model", stage: "observe", timestamp: Date.now() }],
      [readEvents(sourcePath)[0]],
      readEvents("/fixture/other.cjs"),
      readEvents(sourcePath, "other-session"),
      readEvents(sourcePath, "session", "other-turn"),
      readEvents(sourcePath).map(event => event.type === "tool.completed" ? { ...event, payload: { ...event.payload, status: "failed" } } : event),
      readEvents(sourcePath).map(event => event.type === "tool.completed" ? { ...event, payload: { ...event.payload, toolCallId: "other-call" } } : event),
    ]) assert.throws(() => gate.releaseAfterSuccessfulRead(events, owner), /correlated successful/);
    assert.equal(gate.isReleased(), false);
    const response = fetch(gate.url);
    await gate.connection;
    assert.equal(gate.snapshot().pendingConnections, 1);
    const proof = gate.releaseAfterSuccessfulRead(readEvents(sourcePath), owner);
    assert.equal(proof.kind, "correlated-successful-read");
    assert.equal(proof.toolCallId, "read");
    assert.equal(await (await response).text(), "actual read completed");
    assert.deepEqual(gate.releaseAfterSuccessfulRead([], owner), proof);
  } finally { await gate.close(); }
});

test("baseline explicitly pre-releases its gate instead of deadlocking synchronous exec", async () => {
  const gate = await createCheckReadBarrier({ sourcePath: "/fixture/source.cjs", preReleased: true });
  try {
    assert.equal(await (await fetch(gate.url)).text(), "actual read completed");
    assert.equal(gate.snapshot().releaseProof.kind, "baseline-pre-released");
  } finally { await gate.close(); }
});

test("missing read acknowledgement expires at the original 5000ms process budget and cleans up", { timeout: 15000 }, async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "paired-read-timeout-")));
  const gate = await createCheckReadBarrier({ sourcePath: join(cwd, "source.cjs") });
  try {
    await writeFile(join(cwd, "source.cjs"), "module.exports=1;\n");
    await writeFile(join(cwd, "check.cjs"), CHECK_FIXTURE_SOURCE);
    await writeFile(join(cwd, CHECK_BARRIER_URL_FILE), gate.url);
    const running = new ProcessExecutor().runArgv({ file: process.execPath, args: ["check.cjs"], cwd, timeoutMs: 5000, maxOutputBytes: 65536 });
    await Promise.race([gate.connection, running.then(() => { throw new Error("native command settled before opening its read barrier"); })]);
    const result = await running;
    assert.equal(result.status, "timeout");
    const starts = await jsonLines(cwd, "starts.jsonl");
    assert.equal(starts.length, 1);
    assert.equal((await jsonLines(cwd, "native-work.jsonl")).length, 1);
    await assert.rejects(readFile(join(cwd, "exits.jsonl")), error => error.code === "ENOENT");
    assert.throws(() => process.kill(starts[0].pid, 0), error => error.code === "ESRCH");
    assert.equal(gate.isReleased(), false);
  } finally { await gate.close(); await rm(cwd, { recursive: true, force: true }); }
  assert.equal(gate.snapshot().closed, true);
  assert.equal(gate.snapshot().pendingConnections, 0);
});

test("a real delayed source read overlaps and the identical repair command reuses its release", { timeout: 15000 }, async ({ signal }) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "paired-read-real-")));
  const gate = await createCheckReadBarrier({ sourcePath: join(cwd, "source.cjs") });
  const journal = async () => JSON.parse(await readFile(join(cwd, ".state", "managed-commands-v1.json"), "utf8"));
  let h, session, turn, stage = "start", jobId, pollToken = 0, state, failedId;
  let firstDeadline, firstRelease;
  // The turn includes setup and two jobs. Only exec_start knows when the
  // first 5s job budget began; neither polling nor reading may reset it.
  async function waitForMilestone(file) {
    while (true) {
      signal.throwIfAborted();
      const marker = await readFile(join(cwd, file), "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (marker) return;
      assert(Date.now() < firstDeadline, `first job expired waiting for ${file}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
  const call = (name, args) => ScriptedModelProvider.toolCall(name, args);
  const provider = {
    id: "paired-read-gate", listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      const last = request.messages.filter(message => message.role === "tool").at(-1)?.content ?? "";
      let data; try { data = JSON.parse(last); } catch {}
      if (data?.jobId) { jobId = data.jobId; pollToken = data.pollToken; state = data.state; }
      if (stage === "start") { stage = "ready"; yield* call("exec_start", { command: process.execPath, args: ["check.cjs"], yieldMs: 50 }); return; }
      if (stage === "ready") {
        assert.equal(data?.state, "running");
        firstDeadline ??= data.deadlineAt;
        assert(Number.isSafeInteger(firstDeadline));
        assert.equal(data.deadlineAt, firstDeadline);
        if (!request.messages.some(message => message.role === "tool" && message.content.includes("STARTED"))) {
          yield* call("exec_poll", { jobId, pollToken, waitMs: 50 }); return;
        }
        // Wait for the native 2s work milestone, without adding a longer time
        // window. An ungated finite fixture has already exited at this point.
        await waitForMilestone("native-work.jsonl");
        const active = await journal();
        assert.equal(active.length, 1);
        assert.equal(active[0].id, jobId);
        assert.equal(active[0].state, "running");
        assert.equal(active[0].deadlineAt, firstDeadline);
        gate.watchForSuccessfulRead(h.events, { sessionId: session.id, turnId: turn.id });
        stage = "observe"; yield* call("read_file", { path: "source.cjs" }); return;
      }
      if (stage === "observe") {
        // Hold the next model response until the native process records its
        // exit. The read journal alone must advance the gate.
        await waitForMilestone("exits.jsonl");
        assert.equal(gate.isReleased(), true);
        firstRelease ??= gate.snapshot().releaseProof;
        if (state === "running") { yield* call("exec_poll", { jobId, pollToken, waitMs: 1000 }); return; }
        assert.equal(state, "failed");
        assert.equal(data.exitCode, 1);
        failedId = jobId; stage = "retry";
        yield* call("edit_file", { path: "source.cjs", oldText: "module.exports=0;", newText: "module.exports=1;" }); return;
      }
      if (stage === "retry") {
        stage = "recheck";
        yield* call("exec_start", { command: process.execPath, args: ["check.cjs"], yieldMs: 50, supersedes: failedId }); return;
      }
      if (stage === "recheck" && state === "running") { yield* call("exec_poll", { jobId, pollToken, waitMs: 1000 }); return; }
      assert.equal(data?.supersedes, failedId);
      assert.equal(data.state, "succeeded");
      assert.equal(data.exitCode, 0);
      yield* ScriptedModelProvider.text("Use the actual verification result.");
    } }),
  };
  try {
    await writeFile(join(cwd, "source.cjs"), "module.exports=0;\n");
    await writeFile(join(cwd, "check.cjs"), CHECK_FIXTURE_SOURCE);
    await writeFile(join(cwd, CHECK_BARRIER_URL_FILE), gate.url);
    // Keep the live on-disk command journal and durable checkpoints, without
    // a separate JSONL file flush per event in this timed preflight. The
    // independent 48-arm paired protocol still runs with its original store.
    h = await createHarness({
      cwd, dataDir: join(cwd, ".state"), dataStore: "sqlite", profile: "test",
      modelProvider: provider, model: { providerId: provider.id, modelId: "offline" },
      featureFlags: { skills: false, memory: false, mcp: false, delegation: false },
      limits: { maxDurationMs: 15000, maxToolCalls: 30 }, maxIterationsPerTurn: 30,
      managedCommands: { enabled: true, maxJobMs: 5000 },
      sandboxPolicy: {
        filesystem: { mode: "workspace-write", allowedPaths: [cwd] },
        network: { mode: "allowlist", hosts: ["127.0.0.1"] },
        process: { timeoutMs: 5000, maxOutputBytes: 65536 },
      },
      task: { id: "paired-gate", goal: "repair the actual source", completionPolicy: { requiresVerification: true }, verification: [{ kind: "command", command: process.execPath, args: ["-e", "require('node:assert/strict').equal(require('./source.cjs'),1);require('node:assert/strict').equal(JSON.parse(require('node:fs').readFileSync('exits.jsonl','utf8').trim().split('\\n').at(-1)).code,0)"] }] },
    });
    session = await h.runtime.createSession({ agent: h.agents[0], cwd });
    turn = await h.runtime.startTurn(session.id, "failure-repair");
    const outcome = await h.runtime.runTurn(session.id, turn.id, signal);
    assert.equal(outcome.status, "completed", JSON.stringify({
      stage, state, elapsedMs: Date.now() - turn.startedAt, code: outcome.error?.code,
      released: gate.isReleased(), reason: outcome.terminationReason,
    }));
    assert.equal(outcome.grade, "verified_complete");
    const starts = await jsonLines(cwd, "starts.jsonl"), exits = await jsonLines(cwd, "exits.jsonl");
    assert.equal(starts.length, 2);
    assert.deepEqual(exits.map(exit => exit.code), [1, 0]);
    const proof = observeReadOverlap({ events: await h.events.list(session.id), starts, exits, sourcePath: join(cwd, "source.cjs") });
    assert.equal(proof.overlapObserved, true);
    assert(proof.reads.some(read => starts[0].at < read.at && read.at < exits[0].at));
    assert.equal(firstRelease.kind, "correlated-successful-read");
    assert.equal(firstRelease.toolCallId, proof.reads[0].toolCallId);
    assert.equal(gate.snapshot().releaseProof, firstRelease);
    assert.deepEqual(await journal(), []);
  } finally { await h?.close(); await gate.close(); await rm(cwd, { recursive: true, force: true }); }
});

test("journal monitoring waits for the correct owner even without a subsequent model request", { timeout: 5000 }, async () => {
  const sourcePath = "/fixture/source.cjs", owner = { sessionId: "session", turnId: "turn" };
  const gate = await createCheckReadBarrier({ sourcePath });
  try {
    const response = fetch(gate.url);
    await gate.connection;
    let polls = 0;
    gate.watchForSuccessfulRead({ async list(sessionId) {
      assert.equal(sessionId, owner.sessionId);
      polls++;
      if (polls === 1) return readEvents(sourcePath, sessionId, "other-turn");
      if (polls === 2) return [readEvents(sourcePath)[0]];
      return readEvents(sourcePath);
    } }, owner);
    assert.equal((await response).status, 200);
    assert.equal(polls, 3);
    assert.equal(gate.snapshot().releaseProof.turnId, owner.turnId);
  } finally { await gate.close(); }
});

test("closing the gate cancels an in-flight journal check without releasing it", async () => {
  const sourcePath = "/fixture/source.cjs", owner = { sessionId: "session", turnId: "turn" };
  const gate = await createCheckReadBarrier({ sourcePath });
  const started = Promise.withResolvers(), events = Promise.withResolvers();
  try {
    gate.watchForSuccessfulRead({ list() { started.resolve(); return events.promise; } }, owner);
    await started.promise;
    await gate.close();
    events.resolve(readEvents(sourcePath));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(gate.isReleased(), false);
    assert.equal(gate.snapshot().releaseProof, undefined);
  } finally { await gate.close(); }
});

test("a journal failure blocks release and reaches the fixture cleanup result", async () => {
  const sourcePath = "/fixture/source.cjs", owner = { sessionId: "session", turnId: "turn" };
  const gate = await createCheckReadBarrier({ sourcePath });
  gate.watchForSuccessfulRead({ async list() { throw new Error("bad journal"); } }, owner);
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => gate.releaseAfterSuccessfulRead(readEvents(sourcePath), owner), /journal check failed/);
  await assert.rejects(gate.close(), /journal check failed/);
  assert.equal(gate.isReleased(), false);
});
