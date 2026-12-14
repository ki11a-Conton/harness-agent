import { mkdtemp, realpath, readFile, writeFile, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import type { ModelProvider, ModelRequest } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { createHarness, type Harness } from "./create-harness.js";
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function heldCommand() {
  const responses = new Set<ServerResponse>();
  let connected!: () => void;
  const connection = new Promise<void>((resolve) => {
    connected = resolve;
  });
  let released = false;
  const server = createServer((_request, response) => {
    responses.add(response);
    connected();
    response.once("close", () => responses.delete(response));
    if (released) response.end("release");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hold`;
  return {
    loopback: true,
    code: `const fs=require('node:fs');fs.appendFileSync('starts','1');fs.writeFileSync('started','1');fs.writeFileSync('process-pid',String(process.pid));require('node:http').get(${JSON.stringify(url)},response=>{response.resume();response.on('end',()=>{fs.writeFileSync('complete','1');console.log('CHECK_OK')})}).on('error',error=>{console.error(error);process.exitCode=1});`,
    release: () => {
      released = true;
      for (const response of responses) response.end("release");
    },
    waitUntilConnected: (deadlineAt: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Held command did not connect within the original turn budget")),
          Math.max(0, deadlineAt - Date.now()),
        );
        void connection.then(() => {
          clearTimeout(timer);
          resolve();
        });
      }),
    connectedNow: () => responses.size > 0,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
async function create(
  enabled: boolean,
  mode: "finish" | "premature" | "cancel" = "finish",
  overrides: Record<string, unknown> = {},
  controlled?: {
    code: string;
    loopback?: boolean;
    observe?: (token: number) => void;
    ready?: (deadlineAt: number) => Promise<void>;
    afterRead?: (request: ModelRequest, jobId: string) => Promise<void>;
    pollWaitMs?: (token: number) => number;
  },
) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "managed-host-")));
  const requests: ModelRequest[] = [];
  let h: Harness;
  let step = 0,
    jobId = "",
    state = "",
    pollToken = 0;
  const authority = new AbortController();
  await writeFile(join(cwd, "source"), "RELATED");
  const code =
    controlled?.code ??
    "const fs=require('node:fs');fs.appendFileSync('starts','1');fs.writeFileSync('started','1');setTimeout(()=>{fs.writeFileSync('complete','1');console.log('CHECK_OK')},0)";
  const provider: ModelProvider = {
    id: "managed-host-offline",
    listModels: async () => [
      { id: "scripted", capabilities: { contextWindowTokens: 128000 } },
    ],
    createClient: () => ({
      async *generate(request) {
        requests.push(structuredClone(request));
        step++;
        // Consume only actual model-facing tool messages; event previews are
        // intentionally withheld by the production output security boundary.
        for (const message of request.messages.filter(
          (m) => m.role === "tool",
        )) {
          jobId =
            [...message.content.matchAll(/"jobId"\s*:\s*"([^"]+)"/g)].at(
              -1,
            )?.[1] ?? jobId;
          pollToken = Number(
            [...message.content.matchAll(/"pollToken"\s*:\s*(\d+)/g)].at(
              -1,
            )?.[1] ?? pollToken,
          );
          state =
            [...message.content.matchAll(/"state"\s*:\s*"([^"]+)"/g)].at(
              -1,
            )?.[1] ?? state;
        }
        if (step === 2 && state === "running" && controlled?.ready !== undefined)
          await controlled.ready(
            turn.startedAt + (h.config.limits?.maxDurationMs ?? 10000),
          );
        if (step === 3 && controlled?.afterRead) await controlled.afterRead(request, jobId);
        controlled?.observe?.(pollToken);
        if (step === 1)
          yield* ScriptedModelProvider.toolCall(
            enabled ? "exec_start" : "exec",
            {
              command: process.execPath,
              args: ["-e", code],
              ...(enabled ? { yieldMs: 0 } : {}),
            },
          );
        else if (mode === "cancel") {
          authority.abort();
          yield* ScriptedModelProvider.text("Cancelled.");
        } else if (step === 2)
          yield* ScriptedModelProvider.toolCall("read_file", {
            path: "source",
          });
        else if (enabled && mode === "finish" && state !== "succeeded")
          yield* ScriptedModelProvider.toolCall("exec_poll", {
            jobId,
            pollToken,
            waitMs: controlled?.pollWaitMs?.(pollToken) ?? 1000,
          });
        else yield* ScriptedModelProvider.text("Checks complete.");
      },
    }),
  };
  h = await createHarness({
    cwd,
    dataDir: join(cwd, "state"),
    profile: "test",
    modelProvider: provider,
    model: { providerId: provider.id, modelId: "scripted" },
    featureFlags: {
      skills: false,
      delegation: false,
      mcp: false,
      memory: false,
    },
    limits: { maxDurationMs: 10000, maxToolCalls: 15 },
    ...(controlled?.loopback
      ? {
          sandboxPolicy: {
            filesystem: {
              mode: "workspace-write" as const,
              allowedPaths: [cwd],
            },
            network: { mode: "allowlist" as const, hosts: ["127.0.0.1"] },
            process: { timeoutMs: 10000, maxOutputBytes: 65536 },
          },
        }
      : {}),
    task: {
      id: "managed-check",
      goal: "Run check and read related source",
      completionPolicy: { requiresVerification: true },
      verification: [
        {
          kind: "command",
          command: process.execPath,
          args: [
            "-e",
            "if(require('node:fs').readFileSync('complete','utf8')!=='1')process.exit(1)",
          ],
        },
      ],
    },
    ...(enabled ? { managedCommands: { enabled: true, maxJobMs: 5000 } } : {}),
    ...overrides,
  });
  const session = await h.runtime.createSession({ agent: h.agents[0]!, cwd });
  const turn = await h.runtime.startTurn(
    session.id,
    "Run the long project check and inspect the source.",
  );
  return {
    h,
    cwd,
    requests,
    authority,
    session,
    turn,
    run: () => h.runtime.runTurn(session.id, turn.id, authority.signal),
    close: async () => {
      await h.close();
      await rm(cwd, { recursive: true, force: true });
    },
  };
}
it("default-off leaves the old tool list, prompt and blocking execution unchanged", async () => {
  // Isolate blocking exec from state fsync latency within the same 10 s
  // budget. The next case exercises the persistent command journal.
  const f = await create(false, "finish", { dataDir: undefined });
  try {
    expect(f.h.managedCommands).toBeUndefined();
    expect(f.h.registry.has("exec_start")).toBe(false);
    expect(f.h.agents[0]!.systemPrompt).not.toContain("Managed commands:");
    const result = await f.run();
    if (result.status !== "completed") {
      // Offsets distinguish slow child startup from model and
      // verification delays. Never include raw commands, paths or tool output.
      const elapsedMs = Date.now() - f.turn.startedAt;
      const markerMs = (name: string) => stat(join(f.cwd, name)).then(
        (s) => Math.round(s.mtimeMs - f.turn.startedAt), () => null,
      );
      const phasesMs = await f.h.events.list(f.session.id).then(
        (events) => events.filter((e) => e.turnId === f.turn.id && [
          "model.started", "model.completed", "tool.requested", "tool.started",
          "tool.completed", "tool.failed", "verification.step_started",
          "verification.step_completed", "turn.failed",
        ].includes(e.type)).slice(-24).map((e) => [
          e.type, e.timestamp - f.turn.startedAt,
          ...(e.payload.tool === "exec" || e.payload.tool === "read_file" ? [e.payload.tool] : []),
        ]),
        () => null,
      );
      throw new Error("MANAGED_DEFAULT_OFF_ERROR_JSON=" + JSON.stringify({
        status: result.status, statusDetail: result.statusDetail, grade: result.grade,
        terminationReason: result.terminationReason, toolCalls: result.toolCalls, iterations: result.iterations,
        code: result.error?.code, message: result.error?.message.replace(/[\u0000-\u001f]+/gu, " ").slice(0, 500),
        elapsedMs, childStartedMs: await markerMs("started"), childCompleteMs: await markerMs("complete"), phasesMs,
      }));
    }
    expect(result.status).toBe("completed");
    expect(result.grade).toBe("verified_complete");
    expect(f.requests[1]?.messages.some((m) => m.role === "tool" && m.content.includes("CHECK_OK"))).toBe(true);
    expect(f.requests[2]?.messages.some((m) => m.role === "tool" && m.content.includes("RELATED"))).toBe(true);
    expect(await readFile(join(f.cwd, "starts"), "utf8")).toBe("1");
  } finally {
    await f.close();
  }
});
it("real production runtime performs start -> read -> poll -> original command verification", async () => {
  // Keep the real on-disk command journal and checkpoints. Use the SQLite
  // runtime store so JSONL event fsyncs don't consume the 5s job / 10s turn.
  // The child must span the source read; a fixed sleep doesn't prove overlap.
  let childReady = false, sourceSeen = false, journalActive = false;
  const f = await create(true, "finish", { dataStore: "sqlite" }, {
    code: `
      const fs = require("node:fs");
      fs.appendFileSync("starts", "1");
      fs.writeFileSync("started", "1");
      const timer = setInterval(() => {
        if (!fs.existsSync("read-ack")) return;
        clearInterval(timer);
        fs.writeFileSync("complete", "1");
        console.log("CHECK_OK");
      }, 10);
    `,
    ready: async (deadlineAt) => {
      while (!existsSync(join(f.cwd, "started"))) {
        if (Date.now() >= deadlineAt) throw new Error("Managed child never started");
        await delay(10);
      }
      childReady = true;
    },
    afterRead: async (request, jobId) => {
      const lastTool = request.messages.filter((m) => m.role === "tool").at(-1);
      sourceSeen = lastTool?.content.includes("RELATED") === true;
      if (!childReady || !sourceSeen) throw new Error("Missing source read after child startup");
      const journal = JSON.parse(
        await readFile(join(f.cwd, "state/managed-commands-v1.json"), "utf8"),
      );
      journalActive = journal.length === 1 && journal[0].id === jobId && journal[0].state === "running";
      if (!journalActive) throw new Error("Missing active command journal entry for the source read");
      if (existsSync(join(f.cwd, "complete"))) throw new Error("Child completed before read acknowledgement");
      await writeFile(join(f.cwd, "read-ack"), "1");
    },
  });
  try {
    expect(f.h.agents[0]!.tools.allow).toContain("exec_poll");
    expect(f.h.agents[0]!.systemPrompt).toContain("not completion");
    const result = await f.run();
    expect(result.status, JSON.stringify({
      code: result.error?.code, terminationReason: result.terminationReason,
      elapsedMs: Date.now() - f.turn.startedAt, toolCalls: result.toolCalls,
      childReady, sourceSeen, journalActive,
      readAcknowledged: existsSync(join(f.cwd, "read-ack")),
      complete: existsSync(join(f.cwd, "complete")),
    })).toBe("completed");
    expect(result.grade).toBe("verified_complete");
    expect(await readFile(join(f.cwd, "starts"), "utf8")).toBe("1");
    const events = await f.h.events.list(f.session.id);
    const successfulTools = events
      .filter((e) => e.type === "tool.completed" && e.payload.status === "success")
      .map((e) => e.payload.tool);
    expect(successfulTools.slice(0, 3)).toEqual(["exec_start", "read_file", "exec_poll"]);
    expect(
      events.some(
        (e) =>
          e.type === "verification.step_completed" && e.payload.passed === true,
      ),
    ).toBe(true);
    expect(
      f.requests.some((r) =>
        r.messages.some(
          (m) => m.role === "tool" && m.content.includes("CHECK_OK"),
        ),
      ),
    ).toBe(true);
    expect(
      JSON.parse(
        await readFile(join(f.cwd, "state/managed-commands-v1.json"), "utf8"),
      ),
    ).toEqual([]);
  } finally {
    await f.close();
  }
});
it("a premature model completion cannot verify an active command and the finite budget stays final", async () => {
  const controlled = await heldCommand();
  let f: Awaited<ReturnType<typeof create>> | undefined;
  try {
    f = await create(
      true,
      "premature",
      {
        limits: { maxDurationMs: 10000, maxToolCalls: 15 },
        maxIterationsPerTurn: 4,
      },
      controlled,
    );
    const result = await f.run();
    expect(result.status).not.toBe("completed");
    expect(result.grade).not.toBe("verified_complete");
    expect(await f.h.store.listTurns(f.session.id)).toHaveLength(1);
    const events = await f.h.events.list(f.session.id);
    expect(
      events.some(
        (e) => e.type === "tool.started" && e.payload.tool === "exec",
      ),
    ).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === "turn.completed" &&
          e.payload.grade === "verified_complete",
      ),
    ).toBe(false);
  } finally {
    try {
      await f?.close();
    } finally {
      await controlled.close();
    }
  }
});
it("owner cancellation after a returned start cleans up before the turn acknowledgement", async () => {
  const controlled = await heldCommand();
  let f: Awaited<ReturnType<typeof create>> | undefined;
  let pid: number | undefined;
  const alive = (id: number) => {
    try { process.kill(id, 0); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  };
  try {
    f = await create(true, "cancel", {}, {
      ...controlled,
      ready: async (deadlineAt) => {
        await controlled.waitUntilConnected(deadlineAt);
        pid = Number(await readFile(join(f!.cwd, "process-pid"), "utf8"));
        expect(Number.isSafeInteger(pid)).toBe(true);
        expect(pid).toBeGreaterThan(0);
        expect(alive(pid!)).toBe(true);
        await expect(readFile(join(f!.cwd, "complete"))).rejects.toMatchObject({ code: "ENOENT" });
      },
    });
    // A timer could finish before the next provider request on a busy host.
    // Hold the actual effect instead, then cancel the confirmed live command.
    expect((await f.run()).status).toBe("cancelled");
    expect(pid).toBeDefined();
    expect(alive(pid!)).toBe(false);
    expect(await readFile(join(f.cwd, "starts"), "utf8")).toBe("1");
    controlled.release();
    await delay(100);
    await expect(readFile(join(f.cwd, "complete"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    try { await f?.close(); }
    finally { await controlled.close(); }
  }
});
it("refuses enabling without trusted finite deadline and real task verification", async () => {
  for (const overrides of [
    { task: undefined },
    { limits: undefined },
    { limits: { maxDurationMs: Infinity } },
    {
      task: {
        id: "fake",
        goal: "fake",
        verification: [{ kind: "requirement", statement: "trust me" }],
      },
    },
  ]) {
    await expect(create(true, "finish", overrides)).rejects.toThrow(
      /managed commands require/,
    );
  }
});

it("quiet long command polls advance real observation tokens without triggering identical-call recovery", async () => {
  const controlled = await heldCommand();
  const liveObservations = new Map<number, boolean>();
  let f: Awaited<ReturnType<typeof create>> | undefined;
  try {
    f = await create(
      true,
      "finish",
      {
        managedCommands: { enabled: true, maxJobMs: 8000 },
        // This case checks live observation tokens and loop recovery, not
        // disk durability. The other cases retain the real persistent journal.
        dataDir: undefined,
      },
      {
        ...controlled,
        // First prove the actual child is connected and quiet, then collect
        // four nonblocking observations. Four artificial one-second waits
        // consume the original 10s turn on a busy native Windows runner.
        ready: controlled.waitUntilConnected,
        pollWaitMs: (token) => (token < 4 ? 0 : 1000),
        // Four actual observations, independent of machine speed or sleep timing.
        observe: (token) => {
          if (token > 0 && token <= 4)
            liveObservations.set(token, controlled.connectedNow());
          if (token >= 4) controlled.release();
        },
      },
    );
    const outcome = await f.run();
    expect(outcome.status, JSON.stringify(outcome)).toBe("completed");
    expect(outcome.terminationReason, JSON.stringify(outcome)).toBe("verified_complete");
    expect(liveObservations.size).toBe(4);
    expect([...liveObservations.values()].every(Boolean)).toBe(true);
    expect(await readFile(join(f.cwd, "starts"), "utf8")).toBe("1");
    const polls = f.requests
      .flatMap((r) => r.messages)
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.toolCalls ?? [])
      .filter((c) => c.name === "exec_poll");
    expect(
      new Set(polls.map((c) => c.args.pollToken)).size,
    ).toBeGreaterThanOrEqual(4);
  } finally {
    try {
      await f?.close();
    } finally {
      await controlled.close();
    }
  }
});

it.each([true, false])("reconciles linked failures but still requires independent verification (pass: %s)", async pass => {
  const code = "const fs=require('node:fs');const value=fs.readFileSync('source','utf8');" +
    "fs.appendFileSync('attempts',value+';');if(value!=='fixed')process.exitCode=7";
  const receipts: Array<{ jobId: string; state: string; exitCode: number; supersedes?: string }> = [];
  let next: "start" | "observe" | "repair" = "start";
  const provider: ModelProvider = {
    id: "managed-host-offline",
    listModels: async () => [{ id: "scripted", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({
      async *generate(request) {
        if (next === "repair") {
          next = "start";
          yield* ScriptedModelProvider.toolCall("write_file", {
            path: "source", content: receipts.length === 1 ? "partial" : "fixed",
          });
          return;
        }
        if (next === "start") {
          next = "observe";
          yield* ScriptedModelProvider.toolCall("exec_start", {
            command: process.execPath, args: ["-e", code], yieldMs: 0,
            ...(receipts.length ? { supersedes: receipts.at(-1)!.jobId } : {}),
          });
          return;
        }
        const message = request.messages.findLast(m => m.role === "tool")!;
        const envelope = JSON.parse(message.content);
        const receipt = envelope.output ?? envelope;
        if (receipt.state === "running") {
          yield* ScriptedModelProvider.toolCall("exec_poll", {
            jobId: receipt.jobId, pollToken: receipt.pollToken, waitMs: 5000,
          });
          return;
        }
        receipts.push(receipt);
        if (receipt.state === "failed") next = "repair";
        yield* ScriptedModelProvider.text("Check attempt " + receipts.length);
      },
    }),
  };
  const f = await create(true, "finish", {
    // Test the retry chain under the existing turn budget without charging
    // ten scripted model steps for disk journal latency on busy CI hosts.
    dataDir: undefined,
    modelProvider: provider,
    task: {
      id: "repair-chain", goal: "Repair and verify the source",
      completionPolicy: { requiresVerification: true },
      verification: [{
        kind: "command", command: process.execPath,
        args: ["-e", "const fs=require('node:fs');fs.appendFileSync('checks','1');" +
          `if(fs.readFileSync('source','utf8')!=='${pass ? "fixed" : "fully-fixed"}')process.exitCode=8`],
      }],
    },
  });
  try {
    const result = await f.run();
    expect(await readFile(join(f.cwd, "attempts"), "utf8")).toBe("RELATED;partial;fixed;");
    expect(receipts.map(r => [r.state, r.exitCode, r.supersedes])).toEqual([
      ["failed", 7, undefined], ["failed", 7, receipts[0]!.jobId], ["succeeded", 0, receipts[1]!.jobId],
    ]);
    const events = await f.h.events.list(f.session.id);
    expect(result.grade, result.error?.message).toBe(pass ? "verified_complete" : "verification_failed");
    expect(events.filter(e => e.type === "verification.failed").map(e => e.payload.attempt)).toEqual(pass ? [1, 2] : [1, 2, 3]);
    expect(await readFile(join(f.cwd, "checks"), "utf8")).toBe("1");
    expect(events.filter(e => e.type === "verification.step_completed").map(e => e.payload.passed)).toEqual([pass]);
    expect(events.filter(e => e.type === "verification.completed")).toHaveLength(pass ? 1 : 0);
  } finally {
    await f.close();
  }
});
