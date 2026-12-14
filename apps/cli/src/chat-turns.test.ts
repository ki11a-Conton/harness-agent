import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { newEventId, newSessionId, type Session, type Turn } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { chatTurns } from "./chat-turns.js";
import { runCommand, type CommandDeps } from "./commands.js";
import { createDefaultDeps } from "./main.js";
import { createTerminalChatHost } from "./terminal-chat-host.js";

async function chat(deps: CommandDeps, args: string[], lines: string[]) {
  const input = new PassThrough(), output = new PassThrough();
  const host = createTerminalChatHost({ input, output, error: output });
  const begin = vi.spyOn(host, "beginTurn");
  let transcript = "";
  output.on("data", chunk => { transcript += chunk; });
  try {
    deps.chatHost = host;
    input.end(lines.join("\n") + "\n");
    const result = await runCommand(["chat", ...args], deps);
    return { result, transcript, turnsStarted: begin.mock.calls.length };
  } finally { host.close(); }
}

it("indexes real chat turns after restart without re-running a prompt or carrying the index across /new", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "chat-turns-work-"));
  const dataDir = await mkdtemp(join(tmpdir(), "chat-turns-data-"));
  try {
    const scripted = () => new ScriptedModelProvider([
      ScriptedModelProvider.text("private reply"),
      [{ type: "started", timestamp: 0 }, { type: "error", timestamp: 0,
        error: { code: "MODEL_ERROR", message: "private failure", retryable: false, safeToRetry: false } }],
    ]);
    const first = await createDefaultDeps({ cwd, dataDir, provider: scripted() });
    let session: Session, turns: Turn[];
    try {
      const { result } = await chat(first, [cwd], ["private question", "try again", "/quit"]);
      expect(result.exitCode).toBe(1);
      session = (await first.store.listSessions())[0]!;
      turns = await first.store.listTurns(session.id);
      expect(turns.map(turn => turn.status).sort()).toEqual(["completed", "failed"]);
    } finally { await first.close?.(); }

    const provider = scripted();
    const resumed = await createDefaultDeps({ cwd, dataDir, provider });
    try {
      const { result, transcript, turnsStarted } = await chat(resumed, [cwd, "--resume", session.id],
        ["/help", " /turns ", "/turns 1", "/turns=1", "/new", "/turns", "/quit"]);
      expect(turnsStarted, result.lines.join("\n") + transcript).toBe(0);
      expect(result.exitCode, result.lines.join("\n") + transcript).toBe(0);
      const commands = transcript.slice(transcript.indexOf("you> "));
      expect(commands).toContain("/turns  List the last 10 turns");
      expect(commands).toContain("turns: 2 of 2");
      expect(commands).toContain(`failed | unverified_complete | model_error | ${turns.find(t => t.status === "failed")!.id}`);
      expect(commands).toContain(`completed | unverified_complete | model_stopped | ${turns.find(t => t.status === "completed")!.id}`);
      expect(commands).not.toContain("private");
      expect(commands.match(/usage: \/turns/g)).toHaveLength(2);
      expect(commands).toContain("turns: no turns in this session");
      expect(provider.calls).toHaveLength(0);
      expect(await resumed.store.listTurns(session.id)).toEqual(turns);
      expect(await readdir(cwd)).toEqual([]);
    } finally { await resumed.close?.(); }
  } finally {
    await Promise.all([cwd, dataDir].map(path => rm(path, { recursive: true, force: true })));
  }
});

const session = { id: newSessionId() };
function turn(index: number, overrides: Partial<Turn> = {}): Turn {
  return { id: `turn_${index}` as Turn["id"], sessionId: session.id, startedAt: index, status: "completed",
    input: { sessionId: session.id, get text(): string { throw new Error("model-only reference"); } }, ...overrides };
}
const indexOfTurns = (turns: Turn[]) => chatTurns(session, { store: { listTurns: async () => turns } });

it("bounds the current session index and uses stable ID order for equal start times", async () => {
  const turns = Array.from({ length: 12 }, (_, i) => turn(i, { startedAt: i < 4 ? 0 : i }));
  turns.push(turn(99, { sessionId: newSessionId() }));
  const rows = await indexOfTurns(turns);
  expect(rows[0]).toContain("turns: 10 of 12");
  expect(rows.slice(2).map(row => row.split(" | ").at(-1))).toEqual([
    "turn_11", "turn_10", "turn_9", "turn_8", "turn_7", "turn_6", "turn_5", "turn_4", "turn_0", "turn_1",
  ]);
  expect(await indexOfTurns([...turns].reverse())).toEqual(rows);
});

it("shows only stored outcome grades, never promotes legacy, waiting or mismatched outcomes", async () => {
  const verified = { version: 1, eventId: newEventId(), timestamp: 6, status: "completed", statusDetail: "completed",
    grade: "verified_complete", terminationReason: "verified_complete" } as const;
  const rows = await indexOfTurns([
    turn(5, { terminalOutcome: verified, completedAt: 6 }),
    turn(4, { status: "cancelled", terminalOutcome: verified }),
    turn(3, { terminalOutcome: { ...verified, terminationReason: "model_stopped" } }),
    turn(2, { status: "waiting_for_user" }),
    turn(1),
  ]);
  expect(rows.slice(2)).toEqual([
    "1970-01-01T00:00:00.005Z | completed | verified_complete | verified_complete | turn_5",
    "1970-01-01T00:00:00.004Z | cancelled | not recorded | not recorded | turn_4",
    "1970-01-01T00:00:00.003Z | completed | not recorded | model_stopped | turn_3",
    "1970-01-01T00:00:00.002Z | waiting_for_user | not recorded | not recorded | turn_2",
    "1970-01-01T00:00:00.001Z | completed | not recorded | not recorded | turn_1",
  ]);
});

it("does not print corrupt metadata or silently skip a turn with an unknown start time", async () => {
  for (const data of [{ status: "bad\x1b[31m" }, { id: "turn_x\nforged" }, { startedAt: NaN }, { startedAt: Number.MAX_SAFE_INTEGER }]) {
    expect(await indexOfTurns([turn(1), turn(2, data as Partial<Turn>)])).toEqual(["turns unavailable: invalid turn metadata"]);
  }
});

it("accepts a recorded partial grade and rejects malformed step counters without coercion", async () => {
  const stopped = { version: 1, eventId: newEventId(), timestamp: 6, status: "completed", statusDetail: "completed",
    grade: "verified_partial", terminationReason: "model_stopped" } as const;
  const records = [{ passedSteps: 1, totalSteps: 2 }, { passedSteps: "1", totalSteps: 2 }, null];
  const rows = await indexOfTurns(records.map((completionEvidence, i) => turn(3 - i, {
    terminalOutcome: { ...stopped, completionEvidence } as Turn["terminalOutcome"],
  })));
  expect(rows.slice(2).map(row => row.split(" | ")[2])).toEqual(["verified_partial", "not recorded", "not recorded"]);
});
