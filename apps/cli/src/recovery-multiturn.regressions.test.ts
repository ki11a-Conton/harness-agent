import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { newAgentId, newSessionId, newTurnId, type SessionStore, type Turn, type TurnStatus } from "@ar/contracts";
import { createHarness } from "@ar/harness";
import { ScriptedModelProvider } from "@ar/model";
import { JSONLSessionStore } from "@ar/session";
import { recoverListCmd } from "./recover-command.js";

async function seed(store: SessionStore, cwd: string) {
  const unfinished: Turn[] = [];
  const controls: string[] = [];
  const create = async (statuses: readonly TurnStatus[], active = true) => {
    const sessionId = newSessionId();
    await store.createSession({
      id: sessionId, agentId: newAgentId(), model: { providerId: "stub", modelId: "stub-model" },
      cwd, status: active ? "active" : "completed", createdAt: 1, updatedAt: 10,
    });
    for (const [index, status] of statuses.entries()) {
      const terminal = status === "completed" || status === "failed" || status === "cancelled";
      const turn: Turn = {
        id: newTurnId(), sessionId, input: { sessionId, text: "turn " + index },
        status, startedAt: 2 + index * 2, ...(terminal ? { completedAt: 3 + index * 2 } : {}),
      };
      await store.createTurn(turn);
      if (active && !terminal) unfinished.push(turn);
    }
    return sessionId;
  };
  await create(["completed", "running"]);
  await create(["failed", "waiting_for_user"]);
  await create(["cancelled", "waiting_for_approval"]);
  // An unresolved lineage must not be hidden merely because a later turn settled.
  await create(["running", "completed"]);
  controls.push(await create(["completed", "failed", "cancelled"]));
  controls.push(await create(["completed"], false));
  return { unfinished, controls };
}

const cli = join(import.meta.dirname, "../dist/main.js");
async function scanCli(cwd: string, dataDir: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^OPENAI_|^HARNESS_/u.test(key)));
    const child = spawn(process.execPath, [cli, "recover", "list", "--data-dir", dataDir], {
      cwd, env, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", part => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
    const timeout = setTimeout(() => { child.kill(); reject(new Error("recover list fixture timed out")); }, 30_000);
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("close", code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
}

it("built CLI reports all unresolved multi-turn sessions in a reopened JSONL store without changing them", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "cli-recovery-multiturn-")));
  const dataDir = join(cwd, "state");
  try {
    const store = new JSONLSessionStore({ dataDir });
    const { unfinished, controls } = await seed(store, cwd);
    const scan = await scanCli(cwd, dataDir);
    expect.soft(scan.code, scan.stdout + scan.stderr).toBe(1);
    expect.soft(scan.stdout).toContain("unfinished sessions: 4");
    for (const turn of unfinished) {
      expect.soft(scan.stdout).toContain(turn.sessionId);
      expect(await store.getTurn(turn.id)).toEqual(turn);
    }
    for (const id of controls) expect(scan.stdout).not.toContain(id);

    // Once all unsettled rows are explicitly resolved, the scan is clean.
    for (const turn of unfinished) await store.updateTurn({ ...turn, status: "cancelled", completedAt: 20 });
    const settled = await scanCli(cwd, dataDir);
    expect(settled.code, settled.stdout + settled.stderr).toBe(0);
    expect(settled.stdout).toContain("unfinished sessions: 0");
    for (const turn of unfinished) expect(settled.stdout).not.toContain(turn.sessionId);
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 8 }); }
});

it("the recovery scanner finds the same unfinished state after reopening the SQLite harness", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "sqlite-recovery-multiturn-")));
  const config = {
    cwd, dataDir: join(cwd, "state"), dataStore: "sqlite" as const, profile: "test" as const,
    model: { providerId: "stub", modelId: "stub-model" }, modelProvider: new ScriptedModelProvider([]),
  };
  try {
    const initial = await createHarness(config);
    let fixture: Awaited<ReturnType<typeof seed>>;
    try { fixture = await seed(initial.store, cwd); } finally { await initial.close(); }
    const reopened = await createHarness(config);
    try {
      const scan = await recoverListCmd({ store: reopened.store });
      expect.soft(scan.exitCode).toBe(1);
      expect.soft(scan.scan.unfinishedSessions.map(row => row.sessionId).sort())
        .toEqual(fixture.unfinished.map(turn => turn.sessionId).sort());
      for (const turn of fixture.unfinished) expect(await reopened.store.getTurn(turn.id)).toEqual(turn);
      for (const id of fixture.controls) expect(scan.scan.unfinishedSessions.some(row => row.sessionId === id)).toBe(false);
    } finally { await reopened.close(); }
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 8 }); }
});
