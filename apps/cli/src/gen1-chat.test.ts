import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelRequest, Session } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { createDefaultDeps, extractDataDirFlag } from "./main.js";
import { parseChatArguments } from "./chat-command.js";
import { runCommand, runSessionTurn, type CommandDeps } from "./commands.js";
import { createTerminalChatHost } from "./terminal-chat-host.js";

const paths: string[] = [];
afterEach(async () => { await Promise.all(paths.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function root() { const path = await mkdtemp(join(tmpdir(), "gen1-chat-")); paths.push(path); return path; }
function stableProvider(scripted: ScriptedModelProvider, requests: ModelRequest[]) {
  return { id: scripted.id, listModels: scripted.listModels.bind(scripted), createClient(...args: Parameters<typeof scripted.createClient>) {
    const client = scripted.createClient(...args);
    return { async *generate(request: ModelRequest, signal: AbortSignal) { requests.push(request); yield* client.generate(request, signal); } };
  } };
}
function scriptedHost(lines: string[]): NonNullable<CommandDeps["chatHost"]> & { output: string[] } {
  const output: string[] = [];
  return { output, async readMessage() { return lines.shift(); }, beginTurn() { return { async approve() { return "allow"; } }; },
    endTurn() {}, write(line) { output.push(line); } };
}

it("rejects missing, empty and duplicate persistent data-directory options", () => {
  for (const args of [["--data-dir"], ["--data-dir="], ["--data-dir", "--verify", "node check.js"], ["--data-dir", "a", "--data-dir=b"]]) {
    expect(() => extractDataDirFlag(args)).toThrow(/data-dir/);
  }
  expect(extractDataDirFlag(["chat", ".", "--data-dir", "persistent data"])).toEqual({ args: ["chat", "."], dataDir: "persistent data" });
  expect(() => parseChatArguments([".", "--resume"])).toThrow(/requires/);
  expect(() => parseChatArguments([".", "--typo"])).toThrow(/unknown/);
});

it("accepts --continue with a project check, but not another session selector", () => {
  expect(parseChatArguments(["--continue", "--verify", "npm test"])).toEqual({
    cwd: process.cwd(), continue: true, verificationCommand: "npm test",
  });
  expect(() => parseChatArguments(["--continue", "--continue"])).toThrow(/duplicate/);
  expect(() => parseChatArguments(["--continue", "--resume", "session_a"])).toThrow(/--continue.*--resume/);
  expect(() => parseChatArguments(["--resume", "session_a", "--continue"])).toThrow(/--continue.*--resume/);
  expect(() => parseChatArguments(["--continue=session_a"])).toThrow(/unknown/);
});

it("--continue opens only the most recently updated root in the requested project after restart", async () => {
  const cwd = await root(), otherCwd = await root(), dataDir = await root();
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("saved reply")]);
  const first = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider });
  let original: Session;
  try {
    first.chatHost = scriptedHost(["saved task", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(0);
    original = (await first.store.listSessions())[0]!;
    const { agentId, model } = original;
    const newer = await first.sessionService.create({ agentId, model, cwd });
    const child = await first.sessionService.spawnChild(original.id);
    const foreign = await first.sessionService.create({ agentId, model, cwd: otherCwd });
    // Session list order is creation time, not activity. Avoid clock-resolution races.
    await first.store.updateSession({ ...original, createdAt: 1, updatedAt: 30 });
    await first.store.updateSession({ ...newer, createdAt: 2, updatedAt: 20 });
    await first.store.updateSession({ ...child, createdAt: 3, updatedAt: 40 });
    await first.store.updateSession({ ...foreign, createdAt: 4, updatedAt: 50 });
  } finally { await first.close?.(); }

  const second = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider });
  try {
    const host = scriptedHost(["/quit"]); second.chatHost = host;
    const messages = vi.spyOn(second.store, "listMessages");
    const turns = vi.spyOn(second.store, "listTurns");
    const result = await runCommand(["chat", cwd, "--continue"], second);
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(host.output).toContain(`chat: session ${original!.id}`);
    expect(host.output).toContain("you: saved task");
    expect(host.output).toContain("agent: saved reply");
    expect(new Set([...messages.mock.calls, ...turns.mock.calls].map(([id]) => id))).toEqual(new Set([original!.id]));
    expect(provider.calls).toHaveLength(1);
    expect(await second.store.listSessions()).toHaveLength(4);
    expect(await second.store.listTurns(original!.id)).toHaveLength(1);
  } finally { await second.close?.(); }
});

it.each(["model", "extractive"] as const)("keeps %s checkpoints in model context but not in the resumed chat transcript", async source => {
  const cwd = await root(), dataDir = await root();
  await writeFile(join(cwd, "notes.txt"), "Prior observations about this small project.\n".repeat(200));
  const requests: ModelRequest[] = [];
  const answer = "Context checkpoint: this is a real reply.";
  const provider = stableProvider(new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("read_file", { path: "notes.txt" }),
    // Trigger a real compaction without depending on the default token budget.
    [{ type: "error", timestamp: 0, error: { code: "CONTEXT_OVERFLOW", message: "context full", retryable: false, safeToRetry: false } }],
    ScriptedModelProvider.text(source === "model" ? "Read the earlier notes." : ""),
    ScriptedModelProvider.text(answer),
    ScriptedModelProvider.text("Continued."),
  ]), requests);
  const first = await createDefaultDeps({ cwd, dataDir, provider });
  let id: Session["id"];
  try {
    first.chatHost = scriptedHost(["read notes", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(0);
    id = (await first.store.listSessions())[0]!.id;
  } finally { await first.close?.(); }

  const second = await createDefaultDeps({ cwd, dataDir, provider });
  try {
    const before = await second.store.listMessages(id!);
    const checkpoint = before.find(message => message.contextCheckpoint?.source === source);
    expect(checkpoint?.role).toBe("assistant");
    const calls = requests.length;
    for (const selector of [["--continue"], ["--resume", id!]]) {
      const host = scriptedHost(["/reply", "/quit"]); second.chatHost = host;
      expect((await runCommand(["chat", cwd, ...selector], second)).exitCode).toBe(0);
      expect(host.output.filter(line => line.startsWith("you:") || line.startsWith("agent"))).toEqual(["you: read notes", "agent: " + answer]);
      expect(host.output).toContain("reply:\n" + answer);
      expect(requests).toHaveLength(calls);
      expect(await second.store.listMessages(id!)).toEqual(before);
    }
    second.chatHost = scriptedHost(["continue", "/quit"]);
    expect((await runCommand(["chat", cwd, "--continue"], second)).exitCode).toBe(0);
    expect(requests).toHaveLength(calls + 1);
    expect(requests.at(-1)!.messages).toContainEqual(checkpoint);
  } finally { await second.close?.(); }
});

it("--continue includes an empty /new but never guesses across projects, ties or unusable roots", async () => {
  const cwd = await root(), otherCwd = await root(), dataDir = await root();
  const provider = new ScriptedModelProvider([]);
  const deps = await createDefaultDeps({ cwd, dataDir, provider });
  try {
    const seed = scriptedHost(["/new", "/quit"]); deps.chatHost = seed;
    expect((await runCommand(["chat", cwd], deps)).exitCode).toBe(0);
    const sessions = await deps.store.listSessions();
    const newest = sessions.find(session => seed.output.at(-1) === `chat: session ${session.id}`)!;
    const older = sessions.find(session => session.id !== newest.id)!;
    await deps.store.updateSession({ ...older, updatedAt: 10 });
    await deps.store.updateSession({ ...newest, updatedAt: 20 });
    const host = scriptedHost(["/quit"]); deps.chatHost = host;
    expect((await runCommand(["chat", cwd, "--continue"], deps)).exitCode).toBe(0);
    expect(host.output).toContain(`chat: session ${newest.id}`);

    const rejected = scriptedHost(["must not start"]); deps.chatHost = rejected;
    const refuse = async (directory: string, reason: RegExp) => {
      const result = await runCommand(["chat", directory, "--continue"], deps);
      expect(result.exitCode).toBe(1);
      expect(result.lines.join("\n")).toMatch(reason);
    };
    await refuse(otherCwd, /no .*session.*--data-dir/);
    await deps.store.updateSession({ ...newest, updatedAt: 10 });
    await refuse(cwd, /--resume <sessionId>/);
    await deps.store.updateSession({ ...newest, updatedAt: 20, status: "failed" });
    await refuse(cwd, /not active/);
    await deps.store.updateSession({ ...newest, updatedAt: 20 });
    vi.spyOn(deps.store, "getSession").mockResolvedValueOnce(older);
    await refuse(cwd, /metadata changed/);
    await deps.store.updateSession({ ...newest, updatedAt: Number.NaN });
    await refuse(cwd, /timestamp/);
    expect(rejected.output).toEqual([]);
    expect(await deps.store.listSessions()).toHaveLength(2);
    expect(provider.calls).toHaveLength(0);
  } finally { await deps.close?.(); }
});

it("runs two chat turns on one actual runtime session and resumes that same id after restart", async () => {
  const cwd = await root(); const dataDir = await root();
  const initialScript = new ScriptedModelProvider([ScriptedModelProvider.text("first reply"), ScriptedModelProvider.text("second reply")]);
  const provider = stableProvider(initialScript, []);
  const first = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider });
  let id: Session["id"];
  try {
    first.chatHost = scriptedHost(["first task", "second task", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(0);
    const sessions = await first.store.listSessions();
    expect(sessions).toHaveLength(1); id = sessions[0]!.id;
    expect((await first.store.listTurns(id)).map(turn => turn.status)).toEqual(["completed", "completed"]);
    expect((await first.store.listMessages(id)).filter(message => message.role === "user").map(message => message.content)).toEqual(["first task", "second task"]);
  } finally { await first.close?.(); }
  const requests: ModelRequest[] = [];
  const scripted = new ScriptedModelProvider([ScriptedModelProvider.text("third reply")]);
  const resumedProvider = stableProvider(scripted, requests);
  const second = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider: resumedProvider });
  try {
    second.chatHost = scriptedHost(["third task", "/quit"]);
    const result = await runCommand(["chat", cwd, "--resume", id!], second);
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(await second.store.listSessions()).toHaveLength(1);
    expect(await second.store.listTurns(id!)).toHaveLength(3);
    expect(JSON.stringify(requests[0])).toContain("first task");
    expect(JSON.stringify(requests[0])).toContain("second reply");
  } finally { await second.close?.(); }
});

it("reprints only the last answer after a verification retry, including after reopening the session", async () => {
  const cwd = await root(), dataDir = await root();
  const answer = "修好了 👩‍💻\n\treturn 42;";
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.text("superseded answer"),
    ScriptedModelProvider.toolCall("write_file", { path: "answer.txt", content: "not the reply" }),
    [{ type: "started", timestamp: 0 }, { type: "completed", timestamp: 0, result: {
      finishReason: "stop", text: answer, reasoningContent: "private thinking",
    } }],
  ]);
  const config = { cwd, dataDir, provider, task: { id: "reply", goal: "check file", verification: [
    { kind: "command" as const, command: process.execPath, args: ["-e", "process.exit(require('fs').existsSync('answer.txt') ? 0 : 1)"] },
  ] } };
  const first = await createDefaultDeps(config);
  let id: Session["id"];
  try {
    const host = scriptedHost(["Write answer.txt", "/reply", "/quit"]); first.chatHost = host;
    const result = await runCommand(["chat", cwd], first);
    expect(result.exitCode, host.output.join("\n")).toBe(0);
    id = (await first.store.listSessions())[0]!.id;
    const events = await first.events.list(id);
    expect(events.filter(event => event.type === "verification.failed")).toHaveLength(1);
    expect(events.filter(event => event.type === "verification.completed")).toHaveLength(1);
    expect(host.output).toContain(`reply:\n${answer}`);
    expect(provider.calls).toHaveLength(3);
  } finally { await first.close?.(); }

  const second = await createDefaultDeps(config);
  try {
    const before = await second.events.list(id!);
    const messages = await second.store.listMessages(id!);
    const turns = await second.store.listTurns(id!);
    await writeFile(join(cwd, "answer.txt"), "later edit");
    const host = scriptedHost(["/help", " /reply ", "/reply extra", "/reply", "/new", "/reply", "/quit"]);
    second.chatHost = host;
    const result = await runCommand(["chat", cwd, "--resume", id!], second);
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(host.output.filter(line => line.startsWith("reply:"))).toEqual([
      `reply:\n${answer}`, `reply:\n${answer}`, "reply: no turns in this session",
    ]);
    expect(host.output.find(line => line.startsWith("/reply  "))).toContain("final answer");
    expect(host.output).toContain("usage: /reply");
    expect(host.output.join("\n")).not.toContain("private thinking");
    expect(provider.calls).toHaveLength(3);
    expect(await second.store.listTurns(id!)).toEqual(turns);
    expect(await second.store.listMessages(id!)).toEqual(messages);
    expect(await second.events.list(id!)).toEqual(before);
    expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("later edit");
  } finally { await second.close?.(); }
});

it("never reuses an older reply when the latest turn was length-limited, blank or interrupted", async () => {
  const cwd = await root();
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.text("old answer"),
    [{ type: "started", timestamp: 0 }, { type: "completed", timestamp: 0, result: { finishReason: "length", text: "cut off" } }],
    ScriptedModelProvider.text("  \n"),
    [{ type: "started", timestamp: 0 }, { type: "text_delta", text: "partial", timestamp: 0 },
      { type: "error", timestamp: 0, error: { code: "MODEL_ERROR", message: "interrupted", retryable: false, safeToRetry: false } }],
  ]);
  const deps = await createDefaultDeps({ cwd, provider });
  try {
    const host = scriptedHost(["first", "/reply", "long", "/reply", "blank", "/reply", "interrupted", "/reply", "/quit"]);
    deps.chatHost = host;
    expect((await runCommand(["chat", cwd], deps)).exitCode).toBe(1);
    const turns = await deps.store.listTurns((await deps.store.listSessions())[0]!.id);
    expect(turns.map(turn => turn.status)).toEqual(["completed", "completed", "completed", "failed"]);
    expect(turns[1]!.terminalOutcome?.terminationReason).toBe("context_limit");
    expect(host.output.filter(line => line.startsWith("reply:"))).toEqual([
      "reply:\nold answer", ...Array(3).fill("reply: no final answer for the latest turn"),
    ]);
    expect(provider.calls).toHaveLength(4);
  } finally { await deps.close?.(); }
});

it("marks only the interrupted reply when resuming identical visible answers", async () => {
  const cwd = await root(), dataDir = await root();
  const text = "Checks passed. 中文🙂\n";
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text(text), [
    { type: "started", timestamp: 0 },
    { type: "text_delta", text, timestamp: 0 },
    { type: "error", timestamp: 0, error: { code: "MODEL_ERROR", message: "stream interrupted", retryable: false, safeToRetry: false } },
  ]]);
  const first = await createDefaultDeps({ cwd, dataDir, provider });
  let session: Session;
  try {
    first.chatHost = scriptedHost(["check once", "check twice", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(1);
    session = (await first.store.listSessions())[0]!;
    expect((await first.store.listTurns(session.id)).map(turn => turn.status)).toEqual(["completed", "failed"]);
  } finally { await first.close?.(); }

  const second = await createDefaultDeps({ cwd, dataDir, provider });
  try {
    const host = scriptedHost(["/quit"]); second.chatHost = host;
    const result = await runCommand(["chat", cwd, "--resume", session!.id], second);
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(host.output.filter(line => line.startsWith("agent"))).toEqual([`agent: ${text}`, `agent [incomplete]: ${text}`]);
    const replies = (await second.store.listMessages(session!.id)).filter(message => message.role === "assistant");
    expect(replies.map(message => message.content)).toEqual([text, text]);
    expect(replies[1]!.incomplete?.reason).toBe("model_error");
    expect(provider.calls).toHaveLength(2);
  } finally { await second.close?.(); }
});

it("shows a prior turn's writes after restart without admitting a prompt or touching the workspace", async () => {
  const cwd = await root(), dataDir = await root();
  await writeFile(join(cwd, "pre-existing.txt"), "Local note\n");
  const first = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider: stableProvider(new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("write_file", { path: "answer.txt", content: "Proof\n" }),
    ScriptedModelProvider.text("Done"),
  ]), []) });
  let id: Session["id"];
  try {
    first.chatHost = scriptedHost(["Write the proof to answer.txt", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(0);
    expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("Proof\n");
    id = (await first.store.listSessions())[0]!.id;
  } finally { await first.close?.(); }

  const requests: ModelRequest[] = [];
  const second = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1",
    provider: stableProvider(new ScriptedModelProvider([]), requests) });
  try {
    // A historical receipt is not a fresh working-tree diff.
    await writeFile(join(cwd, "answer.txt"), "A later local edit\n");
    const host = scriptedHost(["/changes", "/changes extra", "/new", "/changes", "/quit"]);
    second.chatHost = host;
    const result = await runCommand(["chat", cwd, "--resume", id!], second);
    expect(result.exitCode, result.lines.join("\n") + "\n" + host.output.join("\n")).toBe(0);
    const firstTurn = (await second.store.listTurns(id!))[0]!;
    expect(host.output).toContain(`changes: ${firstTurn.id} (completed)`);
    expect(host.output).toContain('  "answer.txt"');
    expect(host.output).toContain("recorded file writes: 1");
    expect(host.output).toContain("usage: /changes");
    expect(host.output).toContain("changes: no settled turn in this session");
    expect(host.output.join("\n")).not.toContain("pre-existing.txt");
    expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("A later local edit\n");
    expect(requests).toHaveLength(0);
    expect(await second.store.listTurns(id!)).toHaveLength(1);
  } finally { await second.close?.(); }
});

it.each(["--resume", "--continue"])("freezes an empty chat before its first %s", async selector => {
  const cwd = await root(), dataDir = await root();
  const provider = new ScriptedModelProvider([]);
  const config = { cwd, dataDir, provider, agentPrompt: "coding-v1" as const };
  const first = await createDefaultDeps(config);
  let id: Session["id"];
  try {
    first.chatHost = scriptedHost(["/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(0);
    const sessions = await first.store.listSessions();
    expect(sessions).toHaveLength(1);
    id = sessions[0]!.id;
  } finally { await first.close?.(); }

  const changed = await createDefaultDeps({ ...config, agentPrompt: "coding-v2" });
  try {
    const host = scriptedHost(["/quit"]); changed.chatHost = host;
    const args = selector === "--resume" ? [selector, id] : [selector];
    const result = await runCommand(["chat", cwd, ...args], changed);
    expect(result.exitCode, result.lines.join("\n")).toBe(1);
    expect(result.lines.join("\n")).toMatch(/config drifted: .*agentPromptPolicy/);
    expect(host.output).toEqual([]);
    expect((await changed.store.loadStateSnapshot(id))?.["p27.configFingerprint"]).toBe(first.resolvedConfig!.fingerprint);
  } finally { await changed.close?.(); }

  const original = await createDefaultDeps(config);
  try {
    const host = scriptedHost(["/quit"]); original.chatHost = host;
    expect((await runCommand(["chat", cwd, "--resume", id], original)).exitCode).toBe(0);
    expect(host.output).toContain(`chat: session ${id}`);
    expect(await original.store.listSessions()).toHaveLength(1);
    expect(await original.store.listTurns(id)).toEqual([]);
    expect(provider.calls).toHaveLength(0);
  } finally { await original.close?.(); }
});

it("does not publish or retry an empty chat when the initial config snapshot fails", async () => {
  const cwd = await root(), dataDir = await root();
  const provider = new ScriptedModelProvider([]);
  const deps = await createDefaultDeps({ cwd, dataDir, provider, agentPrompt: "coding-v1" });
  try {
    const save = deps.store.saveStateSnapshot.bind(deps.store);
    deps.store.saveStateSnapshot = async (id, snapshot) => {
      if (snapshot["p27.configFingerprint"] !== undefined) throw new Error("baseline write failed");
      await save(id, snapshot);
    };
    const host = scriptedHost(["/quit"]); deps.chatHost = host;
    const result = await runCommand(["chat", cwd], deps);
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("baseline write failed");
    expect(host.output).toEqual([]);
    expect(await deps.store.listSessions()).toEqual([expect.objectContaining({ status: "failed" })]);
    expect(provider.calls).toHaveLength(0);
  } finally { await deps.close?.(); }
});

it("refuses another project and incompatible prompt policy instead of silently forking", async () => {
  const cwd = await root(); const otherCwd = await root(); const dataDir = await root();
  const deps = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider: new ScriptedModelProvider([ScriptedModelProvider.text("initial reply")]) });
  let id: Session["id"];
  try {
    deps.chatHost = scriptedHost(["initial task", "/quit"]);
    await runCommand(["chat", cwd], deps);
    id = (await deps.store.listSessions())[0]!.id;
    expect((await runCommand(["chat", otherCwd, "--resume", id], deps)).lines.join("\n")).toContain("belongs to project");
  } finally { await deps.close?.(); }
  const legacy = await createDefaultDeps({ cwd, dataDir, agentPrompt: "legacy", provider: new ScriptedModelProvider([]) });
  try {
    legacy.chatHost = scriptedHost(["/quit"]);
    expect((await runCommand(["chat", cwd, "--resume", id!], legacy)).exitCode).toBe(1);
    expect(await legacy.store.listSessions()).toHaveLength(1);
    // A compatible but older session must not replace the newest one.
    expect((await runCommand(["chat", cwd], legacy)).exitCode).toBe(0);
    const compatible = (await legacy.store.listSessions()).find(session => session.id !== id!)!;
    await legacy.store.updateSession({ ...compatible, updatedAt: 1 });
    const result = await runCommand(["chat", cwd, "--continue"], legacy);
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toMatch(/config drifted/);
    expect(await legacy.store.listSessions()).toHaveLength(2);
  } finally { await legacy.close?.(); }
});

it("reads measured usage after reopening a real session without sending another prompt", async () => {
  const cwd = await root(), dataDir = await root();
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.text("earlier turn"),
    [
      { type: "started", timestamp: 0 },
      { type: "text_delta", text: "final answer", timestamp: 0 },
      { type: "usage", usage: { inputTokens: 70 }, timestamp: 0 },
      { type: "completed", result: { finishReason: "stop", text: "final answer",
        usage: { inputTokens: 100, outputTokens: 17, cacheReadTokens: 23 } }, timestamp: 0 },
    ],
  ]);
  const first = await createDefaultDeps({ cwd, dataDir, provider });
  let id: Session["id"];
  try {
    first.chatHost = scriptedHost(["first task", "second task", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(0);
    id = (await first.store.listSessions())[0]!.id;
    expect(provider.calls).toHaveLength(2);
  } finally { await first.close?.(); }
  const second = await createDefaultDeps({ cwd, dataDir, provider });
  try {
    const before = await second.events.list(id!);
    const turns = await second.store.listTurns(id!);
    const host = scriptedHost(["/help", "/usage", "/usage extra",
      "/usage=1", "/changes=1", "/reply=1", "/turns=1", "/reply", "/turns", "/new", "/usage", "/quit"]);
    second.chatHost = host;
    expect((await runCommand(["chat", cwd, "--resume", id!], second)).exitCode).toBe(0);
    expect(host.output.find(line => line.startsWith("/help  "))).toContain("/usage");
    expect(host.output).toContain(`usage: ${turns[1]!.id} (completed)`);
    expect(host.output).toContain("journal model attempts: 1");
    expect(host.output).toContain("input tokens (includes cache): 100 (1/1 correlated attempts measured)");
    expect(host.output).toContain("output tokens: 17 (1/1 correlated attempts measured)");
    expect(host.output).toContain("cache read tokens (input subset): 23 (1/1 correlated attempts measured)");
    expect(host.output.filter(line => line.startsWith("usage: /"))).toEqual([
      "usage: /usage", "usage: /usage", "usage: /changes", "usage: /reply", "usage: /turns",
    ]);
    expect(host.output).toContain("reply:\nfinal answer");
    expect(host.output).toContain("turns: 2 of 2 (newest first by start time)");
    expect(host.output).toContain("usage: no settled turn in this session");
    expect(provider.calls).toHaveLength(2);
    expect(await second.store.listTurns(id!)).toEqual(turns);
    expect(await second.events.list(id!)).toEqual(before);
  } finally { await second.close?.(); }
});

it.each([
  ["initial", "/quit"], ["--continue", "/quit"], ["--resume", " /exit  "],
])("%s: quitting at the question prompt leaves it unanswered until an explicit reply", async (mode, quit) => {
  const cwd = await root(), dataDir = await root();
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Which color?", reason: "choice_required" }),
    ScriptedModelProvider.text("Recorded."),
  ]);
  const chat = async (args: string[], lines: string) => {
    const deps = await createDefaultDeps({ cwd, dataDir, provider });
    const input = new PassThrough(), output = new PassThrough();
    const host = createTerminalChatHost({ input, output, error: output });
    deps.chatHost = host;
    try {
      input.end(lines);
      await runCommand(["chat", cwd, ...args], deps);
      const [session] = await deps.store.listSessions();
      const turns = await deps.store.listTurns(session!.id);
      const pending = await deps.askUserStore!.listPending(session!.id);
      const messages = await deps.store.listMessages(session!.id);
      return { session, turns, pending, messages };
    } finally { host.close(); await deps.close?.(); }
  };

  const before = mode === "initial" ? undefined : await chat([], "Choose a color.\n");
  const args = mode === "--resume" ? ["--resume", before!.session!.id] : mode === "--continue" ? ["--continue"] : [];
  const paused = await chat(args, (before ? "" : "Choose a color.\n") + quit + "\nnot another task\n");
  expect(provider.calls).toHaveLength(1);
  expect(paused.turns.map(turn => turn.status)).toEqual(["waiting_for_user"]);
  expect(paused.pending).toHaveLength(1);
  if (before) {
    expect(paused.pending).toEqual(before.pending);
    expect(paused.messages).toEqual(before.messages);
  }

  const resumed = await chat(["--continue"], "blue\n/quit\n");
  expect(provider.calls).toHaveLength(2);
  expect(resumed.turns).toMatchObject([{ id: paused.turns[0]!.id, status: "completed" }]);
  expect(resumed.pending).toEqual([]);
  expect(resumed.messages.filter(message => message.askId === paused.pending[0]!.id).map(message => message.content))
    .toEqual(["[user reply to your question]\nblue"]);
});

it("routes message and approval input through one queue; EOF denies and the next turn gets a fresh signal", async () => {
  const input = new PassThrough(); const output = new PassThrough(); const error = new PassThrough();
  const host = createTerminalChatHost({ input, output, error });
  try {
    input.write("first task\nallow\nsecond task\n");
    expect(await host.readMessage()).toBe("first task");
    const first = host.beginTurn();
    expect(await first.approve({ id: "test", action: "exec", target: "check", reason: "test" } as never, new AbortController().signal)).toBe("allow");
    host.endTurn();
    expect(await host.readMessage()).toBe("second task");
    const second = host.beginTurn();
    expect(second.signal).not.toBe(first.signal);
    input.end();
    expect(await second.approve({ id: "test", action: "edit", target: "file", reason: "test" } as never, new AbortController().signal)).toBe("deny");
    host.endTurn(); expect(await host.readMessage()).toBeUndefined();
  } finally { host.close(); }
});

it("idle Ctrl-C and explicit close discard queued work, while active Ctrl-C permits a new turn", async () => {
  for (const close of ["interrupt", "close"] as const) {
    const input = new PassThrough(); const output = new PassThrough();
    const host = createTerminalChatHost({ input, output, error: output });
    try {
      input.write("must not execute after closing\n");
      if (close === "interrupt") process.emit("SIGINT"); else host.close();
      expect(await host.readMessage()).toBeUndefined();
      expect(() => host.beginTurn()).toThrow(/closed/);
    } finally { host.close(); input.destroy(); }
  }
  const input = new PassThrough(); const output = new PassThrough();
  const host = createTerminalChatHost({ input, output, error: output });
  try {
    const first = host.beginTurn();
    process.emit("SIGINT");
    expect(first.signal?.aborted).toBe(true);
    host.endTurn();
    input.write("next task\n");
    expect(await host.readMessage()).toBe("next task");
    expect(host.beginTurn().signal?.aborted).toBe(false);
  } finally { host.close(); input.destroy(); }
});

it("a signal already cancelled before execution terminalizes the created turn without calling the model", async () => {
  const cwd = await root();
  const requests: ModelRequest[] = [];
  const deps = await createDefaultDeps({ cwd, agentPrompt: "coding-v1", provider: stableProvider(new ScriptedModelProvider([]), requests) });
  const controller = new AbortController(); controller.abort();
  deps.runHost = { signal: controller.signal, async approve() { throw new Error("cancelled turn must not request approval"); } };
  try {
    const result = await runCommand(["run", cwd, "must not execute"], deps);
    expect(result.exitCode).toBe(1);
    const sessions = await deps.store.listSessions();
    const turns = await deps.store.listTurns(sessions[0]!.id);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.status).toBe("cancelled");
    expect(requests).toHaveLength(0);
  } finally { await deps.close?.(); }
});

it("a cancelled later turn never reports a previous turn's reply or successful verification", async () => {
  const cwd = await root();
  const deps = await createDefaultDeps({ cwd, agentPrompt: "coding-v1", provider: new ScriptedModelProvider([ScriptedModelProvider.text("first task reply")]),
    task: { id: "chat-truth", goal: "verify", verification: [{ kind: "command", command: process.execPath, args: ["-e", "process.exit(0)"] }] } });
  deps.runHost = { async approve() { return "allow"; } };
  try {
    expect((await runCommand(["run", cwd, "first task"], deps)).exitCode).toBe(0);
    const session = (await deps.store.listSessions())[0]!;
    const controller = new AbortController(); controller.abort();
    deps.runHost = { signal: controller.signal, async approve() { throw new Error("cancelled turn must not approve"); } };
    const second = await runSessionTurn(session, "cancelled second task", deps);
    expect(second.lines.join("\n")).toContain("summary: (no assistant text)");
    expect(second.lines.join("\n")).toContain("verification: not run");
    expect(second.lines.join("\n")).not.toContain("verification: passed");
  } finally { await deps.close?.(); }
});

it("prints a reusable chat command for the effective data directory and explicit verification only", async () => {
  const cwd = await root(), dataDir = await root();
  const verify = "node --test 'Blue Sky $HOME.test.js'";
  const deps = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider: new ScriptedModelProvider([]),
    task: { id: "cli-chat", goal: "check", verification: [{ kind: "command", command: verify }] } });
  try {
    deps.resumeVerification = { source: "flag", command: verify };
    deps.chatHost = scriptedHost(["/quit"]);
    const result = await runCommand(["chat", cwd, "--verify", verify], deps);
    const session = (await deps.store.listSessions())[0]!;
    const hint = result.lines.find(line => line.includes("agent chat"))!;
    expect(hint).toContain("--data-dir");
    expect(hint).toContain("--verify");
    if (process.platform === "win32") {
      expect(hint).toContain("PowerShell");
      expect(hint).toContain("'node --test ''Blue Sky $HOME.test.js'''");
    } else {
      // Capture argv in a shell function; the check is an argument, never run.
      const { execFileSync } = await import("node:child_process");
      const command = hint.slice(hint.indexOf("agent chat"));
      const captured = execFileSync("/bin/sh", ["-c", `agent() { printf '%s\\0' "$@"; }\n${command}`], { encoding: "utf8" });
      const { args, dataDir: resumedDir } = extractDataDirFlag(captured.split("\0").slice(0, -1));
      expect(resumedDir).toBe(dataDir);
      expect(args[0]).toBe("chat");
      expect(parseChatArguments(args.slice(1))).toEqual({ cwd, resume: session.id, verificationCommand: verify });
    }
  } finally { await deps.close?.(); }
});

it("does not print the value of managed environment verification in a resume command", async () => {
  const cwd = await root(), dataDir = await root();
  vi.stubEnv("HARNESS_MANAGED_COMMANDS", "1");
  vi.stubEnv("HARNESS_VERIFY_COMMAND", "node local-only-check.js");
  try {
    const deps = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v2", provider: new ScriptedModelProvider([]) });
    try {
      deps.chatHost = scriptedHost(["/quit"]);
      const result = await runCommand(["chat", cwd], deps);
      expect(result.exitCode).toBe(0);
      expect(result.lines.join("\n")).toContain("HARNESS_VERIFY_COMMAND");
      expect(result.lines.join("\n")).toContain("coding-v2");
      expect(result.lines.join("\n")).not.toMatch(/--verify|local-only-check/);
    } finally { await deps.close?.(); }
  } finally { vi.unstubAllEnvs(); }
});

it("keeps the one-shot run policy and store in both the initial and repeated question EOF hints", async () => {
  const cwd = await root(), dataDir = await root();
  const deps = await createDefaultDeps({ cwd, dataDir, agentPrompt: "legacy", provider: new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Which color?", reason: "choice_required", options: ["blue", "green"] }),
  ]) });
  try {
    const run = await runCommand(["run", cwd, "choose color"], deps);
    expect(run.lines).toContain("status: waiting_for_user");
    const session = (await deps.store.listSessions())[0]!;
    const hint = run.lines.find(line => line.includes("agent chat"))!;
    expect(hint).toContain("HARNESS_AGENT_PROMPT");
    expect(hint).toContain("legacy");
    expect(hint).toContain(dataDir);
    expect(hint).toContain(session.id);
    const host = scriptedHost([]);
    deps.chatHost = host;
    const resumed = await runCommand(["chat", cwd, "--resume", session.id], deps);
    expect(resumed.lines.join("\n")).toContain("chat paused");
    expect(host.output).toContain(hint);
    expect(await deps.store.listTurns(session.id)).toHaveLength(1);
  } finally { await deps.close?.(); }
});

it("labels PowerShell quoting and falls back to data for multiline text or nonpersistent sessions", async () => {
  const { chatResumeLines } = await import("./chat-resume.js");
  const session = { id: "session_example" as Session["id"], cwd: "C:\\Blue's Team" };
  const deps = { doctor: { dataDir: "C:\\Saved chats" } };
  const windows = chatResumeLines(session, deps, "win32").join("\n");
  expect(windows).toContain("PowerShell");
  expect(windows).toContain("'C:\\Blue''s Team'");
  expect(windows).toContain("finally { $env:HARNESS_AGENT_PROMPT = $old }");
  const command = "node\ncheck.js";
  const [fallback] = chatResumeLines(session, { ...deps, resumeVerification: { source: "flag", command } }, "linux");
  expect(fallback).not.toContain("\n");
  expect(JSON.parse(fallback!.slice(fallback!.indexOf("{"))).argv.at(-1)).toBe(command);
  expect(chatResumeLines(session, { doctor: {} }).join("\n")).not.toContain("--resume");
});

it.each([
  { source: "model", text: "" },
  { source: "extractive", text: "" },
  { source: "model", text: "Context checkpoint (quoted historical DATA, still a real reply). 中文🙂" },
])("shows only visible text after a model error following $source compaction (prefix: $text)", async ({ source, text }) => {
  const cwd = await root();
  await writeFile(join(cwd, "notes.txt"), "Prior observations about this small project.\n".repeat(200));
  const requests: ModelRequest[] = [];
  const provider = stableProvider(new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("read_file", { path: "notes.txt" }),
    [{ type: "error", timestamp: 0, error: { code: "CONTEXT_OVERFLOW", message: "context full", retryable: false, safeToRetry: false } }],
    ScriptedModelProvider.text(source === "model" ? "Read the earlier notes." : ""),
    [{ type: "started", timestamp: 0 }, ...(text ? [{ type: "text_delta" as const, text, timestamp: 0 }] : []),
      { type: "error", timestamp: 0, error: { code: "MODEL_ERROR", message: "interrupted", retryable: false, safeToRetry: false } }],
  ]), requests);
  const deps = await createDefaultDeps({ cwd, provider });
  try {
    const result = await runCommand(["run", cwd, "read notes"], deps);
    expect(result.exitCode).toBe(1);
    expect(result.lines).toContain("termination: model_error");
    const session = (await deps.store.listSessions())[0]!;
    const checkpoint = (await deps.store.listMessages(session.id)).find(message => message.contextCheckpoint?.source === source);
    expect(checkpoint?.role).toBe("assistant");
    expect(requests).toHaveLength(4);
    expect(requests.at(-1)!.messages).toContainEqual(checkpoint);
    expect(result.lines).toContain(`summary: ${text || "(no assistant text)"}`);
    expect(result.lines.join("\n")).not.toContain(checkpoint!.content);
  } finally { await deps.close?.(); }
});

it("does not summarize a rejected earlier answer when the retry hits the output cap without text", async () => {
  const cwd = await root();
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("superseded answer"), [
    { type: "completed", timestamp: 0, result: { finishReason: "length", reasoningContent: "private capped reasoning" } },
  ]]);
  const deps = await createDefaultDeps({ cwd, provider, task: { id: "empty-cap", goal: "check",
    verification: [{ kind: "command", command: process.execPath, args: ["-e", "process.exit(1)"] }] } });
  deps.runHost = { async approve() { return "allow"; } };
  try {
    const result = await runCommand(["run", cwd, "check"], deps);
    expect(provider.calls).toHaveLength(2);
    expect(result.lines).toContain("termination: context_limit");
    expect(result.lines).toContain("summary: (no assistant text)");
    expect(result.lines).toContainEqual(expect.stringMatching(/^verification: failed:/));
    expect(result.exitCode).toBe(1);
    expect(result.lines).toContain("remaining issues: required verification did not pass");
  } finally { await deps.close?.(); }
});

it("a capped chat turn cannot inherit a previous turn's passing check or report success on exit", async () => {
  const cwd = await root();
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("first answer"), [
    { type: "completed", timestamp: 0, result: { finishReason: "length", text: "check passed" } },
  ]]);
  const deps = await createDefaultDeps({ cwd, provider, task: { id: "chat-exit", goal: "check",
    verification: [{ kind: "command", command: process.execPath, args: ["-e", "process.exit(0)"] }] } });
  try {
    const host = scriptedHost(["first task", "next task", "/quit"]); deps.chatHost = host;
    const result = await runCommand(["chat", cwd], deps);
    expect(provider.calls).toHaveLength(2);
    expect(host.output.filter(line => line.startsWith("verification:"))).toEqual(["verification: passed", "verification: not run"]);
    expect(host.output).toContain("summary: check passed");
    const session = (await deps.store.listSessions())[0]!;
    expect(await deps.store.listTurns(session.id)).toMatchObject([
      { status: "completed", terminalOutcome: { grade: "verified_complete" } },
      { status: "completed", terminalOutcome: { grade: "unverified_complete", terminationReason: "context_limit" } },
    ]);
    expect(result.exitCode).toBe(1);
    expect(host.output.filter(line => line.startsWith("remaining issues:"))).toEqual([
      "remaining issues: (none)", "remaining issues: required verification did not pass",
    ]);
  } finally { await deps.close?.(); }
});

it("distinguishes a capped answer from an identical normal one after restart without replaying either", async () => {
  const cwd = await root(), dataDir = await root(), text = "Checks passed. 中文🙂\n";
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text(text), [
    { type: "started", timestamp: 0 },
    { type: "completed", timestamp: 0, result: { finishReason: "length", text, reasoningContent: "private capped reasoning" } },
  ]]);
  const first = await createDefaultDeps({ cwd, dataDir, provider });
  let session: Session;
  try {
    first.chatHost = scriptedHost(["one", "two", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(0);
    session = (await first.store.listSessions())[0]!;
  } finally { await first.close?.(); }

  const second = await createDefaultDeps({ cwd, dataDir, provider });
  try {
    const before = await second.store.listMessages(session!.id);
    const host = scriptedHost(["/reply", "/quit"]); second.chatHost = host;
    expect((await runCommand(["chat", cwd, "--continue"], second)).exitCode).toBe(0);
    expect(host.output.filter(line => line.startsWith("agent"))).toEqual(["agent: " + text, "agent [incomplete]: " + text]);
    expect(host.output).toContain("reply: no final answer for the latest turn");
    expect(before.filter(message => message.role === "assistant").map(message => message.content)).toEqual([text, text]);
    expect(JSON.stringify(before)).not.toContain("private capped reasoning");
    expect(await second.store.listMessages(session!.id)).toEqual(before);
    expect(provider.calls).toHaveLength(2);
  } finally { await second.close?.(); }
});

it("labels an explicit provider error as incomplete after reopening", async () => {
  const cwd = await root(), dataDir = await root();
  const text = "Checks passed. 中文🙂\n";
  const error = { code: "MODEL_ERROR" as const, message: "stream interrupted", retryable: false, safeToRetry: false };
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text(text), [
    { type: "started", timestamp: 0 },
    { type: "text_delta", text, timestamp: 0 },
    { type: "completed", timestamp: 0, result: { finishReason: "error", text, error } },
  ]]);
  const first = await createDefaultDeps({ cwd, dataDir, provider });
  let session: Session;
  try {
    first.chatHost = scriptedHost(["check once", "check twice", "/quit"]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(1);
    session = (await first.store.listSessions())[0]!;
    expect((await first.store.listTurns(session.id)).map(turn => turn.status)).toEqual(["completed", "failed"]);
  } finally { await first.close?.(); }

  const second = await createDefaultDeps({ cwd, dataDir, provider });
  try {
    const host = scriptedHost(["/quit"]); second.chatHost = host;
    const result = await runCommand(["chat", cwd, "--resume", session!.id], second);
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(host.output.filter(line => line.startsWith("agent"))).toEqual([`agent: ${text}`, `agent [incomplete]: ${text}`]);
    const replies = (await second.store.listMessages(session!.id)).filter(message => message.role === "assistant");
    expect(replies.map(message => message.content)).toEqual([text, text]);
    expect(replies[1]!.incomplete?.reason).toBe("model_error");
    expect(provider.calls).toHaveLength(2);
  } finally { await second.close?.(); }
});

it.each([false, true])("delivers all current CLI progress once even when the turn finishes between polls, durable=%s", async durable => {
  const cwd = await root(), dataDir = durable ? await root() : undefined;
  const deps = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1",
    provider: new ScriptedModelProvider([ScriptedModelProvider.text("one"), ScriptedModelProvider.text("two")]) });
  const seen: Array<{ sequence: number; type: string; turnId: string | undefined }> = [];
  // Hold the CLI polling interval, leaving real RPC, storage and model calls intact.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    deps.runHost = {
      approve: async () => "deny",
      event: ({ sequence, type, turnId }) => { seen.push({ sequence, type, turnId }); },
    };
    expect((await runCommand(["run", cwd, "first"], deps)).exitCode).toBe(0);
    const session = (await deps.store.listSessions())[0]!;
    expect((await runSessionTurn(session, "second", deps)).exitCode).toBe(0);
    const journal = await deps.events.list(session.id);
    const progress = (type: string) => ["model.started", "model.completed", "turn.completed"].includes(type);
    const expected = journal.filter(e => progress(e.type)).map(({ sequence, type, turnId }) => ({ sequence, type, turnId }));
    expect(expected.filter(e => e.type === "model.started")).toHaveLength(2);
    expect(seen.filter(e => progress(e.type))).toEqual(expected);
    expect(new Set(seen.map(e => e.sequence)).size).toBe(seen.length);
  } finally {
    vi.useRealTimers();
    await deps.close?.();
  }
});

it("does not repeat live CLI progress when flushing the tail of a settled turn", async () => {
  const cwd = await root(), seen: string[] = [];
  let during: string[] = [];
  async function* reply() {
    await vi.advanceTimersByTimeAsync(25);
    during = [...seen];
    yield* ScriptedModelProvider.text("ok");
  }
  const deps = await createDefaultDeps({ cwd, agentPrompt: "coding-v1", provider: new ScriptedModelProvider([reply()]) });
  deps.runHost = { approve: async () => "deny", event: event => { seen.push(event.type); } };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    expect((await runCommand(["run", cwd, "short"], deps)).exitCode).toBe(0);
    expect(during).toContain("model.started");
    expect(seen.filter(t => t === "model.started" || t === "model.completed" || t === "turn.completed"))
      .toEqual(["model.started", "model.completed", "turn.completed"]);
  } finally {
    vi.useRealTimers();
    await deps.close?.();
  }
});
