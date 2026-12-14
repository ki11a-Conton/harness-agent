import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it } from "vitest";
import type { AskUserRequest, ModelRequest, Session } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { createDefaultDeps } from "./main.js";
import { runCommand, runSessionTurn } from "./commands.js";
import { createTerminalChatHost } from "./terminal-chat-host.js";

const paths: string[] = [];
afterEach(async () => { await Promise.all(paths.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function root() { const path = await mkdtemp(join(tmpdir(), "final-cli-question-")); paths.push(path); return path; }
const ask = () => ScriptedModelProvider.toolCall("ask_user", { question: "Which target?", reason: "choice_required", options: ["blue", "green"] });
function provider(script: ConstructorParameters<typeof ScriptedModelProvider>[0], requests: ModelRequest[]) {
  const source = new ScriptedModelProvider(script);
  return { id: source.id, listModels: source.listModels.bind(source), createClient(...args: Parameters<typeof source.createClient>) {
    const client = source.createClient(...args);
    return { async *generate(request: ModelRequest, signal: AbortSignal) { requests.push(request); yield* client.generate(request, signal); } };
  } };
}
function terminal(lines: string[], questions: AskUserRequest[], answers: (string | undefined)[], controller?: AbortController) {
  const output: string[] = [];
  const runHost = { ...(controller ? { signal: controller.signal } : {}), approve: async () => "deny" as const,
    ask: async (request: AskUserRequest, _signal: AbortSignal) => { questions.push(request); return answers.shift(); } };
  return { output, readMessage: async () => lines.shift(), beginTurn: () => runHost, endTurn() {}, write: (value: string) => { output.push(value); } };
}

it("answers a CLI model question and continues the same actual turn exactly once", async () => {
  const cwd = await root(), dataDir = await root(), requests: ModelRequest[] = [], questions: AskUserRequest[] = [];
  const deps = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider: provider([ask(), ScriptedModelProvider.text("implemented blue")], requests) });
  try {
    deps.chatHost = terminal(["implement target", "/quit"], questions, ["blue"]);
    const result = await runCommand(["chat", cwd], deps);
    expect(result.exitCode, result.lines.join("\n")).toBe(0); expect(questions).toHaveLength(1);
    const session = (await deps.store.listSessions())[0]!;
    const turns = await deps.store.listTurns(session.id); expect(turns).toHaveLength(1); expect(turns[0]!.status).toBe("completed");
    const replies = (await deps.store.listMessages(session.id)).filter(message => message.askId !== undefined);
    expect(replies).toHaveLength(1); expect(replies[0]!.turnId).toBe(turns[0]!.id); expect(replies[0]!.content).toContain("blue");
    expect(JSON.stringify(requests[1])).toContain("[user reply to your question]");
    expect(await deps.askUserStore!.listPending(session.id)).toEqual([]);
  } finally { await deps.close?.(); }
});

it.each(["--resume", "--continue"])("answers a durable EOF question after CLI restart via %s without a new task", async selector => {
  const cwd = await root(), dataDir = await root(), firstRequests: ModelRequest[] = [];
  const first = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider: provider([ask()], firstRequests) });
  let session: Session;
  try {
    first.chatHost = terminal(["implement target"], [], [undefined]);
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(1);
    session = (await first.store.listSessions())[0]!;
    expect((await first.store.listTurns(session.id))[0]!.status).toBe("waiting_for_user");
  } finally { await first.close?.(); }
  const requests: ModelRequest[] = [], questions: AskUserRequest[] = [];
  const second = await createDefaultDeps({ cwd, dataDir, agentPrompt: "coding-v1", provider: provider([ScriptedModelProvider.text("resumed implementation")], requests) });
  try {
    second.chatHost = terminal(["/quit"], questions, ["blue"]);
    const result = await runCommand(["chat", cwd, selector, ...(selector === "--resume" ? [session!.id] : [])], second);
    expect(result.exitCode, result.lines.join("\n")).toBe(0); expect(questions).toHaveLength(1);
    expect(await second.store.listTurns(session!.id)).toHaveLength(1);
    expect((await second.store.listTurns(session!.id))[0]!.status).toBe("completed");
    expect(JSON.stringify(requests[0])).toContain("[user reply to your question]");
  } finally { await second.close?.(); }
});

it("Ctrl-C while waiting for an answer cancels the actual parked turn without answering it", async () => {
  const cwd = await root(), dataDir = await root(), controller = new AbortController();
  const deps = await createDefaultDeps({ cwd, dataDir, provider: provider([ask()], []) });
  const host = { signal: controller.signal, approve: async () => "deny" as const,
    ask: async (_request: AskUserRequest, signal: AbortSignal) => {
      controller.abort(); expect(signal.aborted).toBe(true); return undefined;
    } };
  deps.runHost = host;
  try {
    const sessions = await deps.rpc.request("agent.list") as Array<{ id: string }>;
    const session = await deps.rpc.request("session.create", { agentId: sessions[0]!.id, cwd }) as Session;
    const result = await runSessionTurn(session, "choose target", deps);
    expect(result.exitCode).toBe(1); expect(result.lines, result.lines.join("\n")).toContain("status: cancelled");
    expect((await deps.store.listTurns(session.id))[0]!.status).toBe("cancelled");
    expect((await deps.store.listMessages(session.id)).some(message => message.askId !== undefined)).toBe(false);
  } finally { await deps.close?.(); }
});

it("one real terminal queue routes question answers and later approvals to their own owners", async () => {
  const cwd = await root(), dataDir = await root(), input = new PassThrough(), output = new PassThrough();
  const host = createTerminalChatHost({ input, output, error: output });
  const deps = await createDefaultDeps({ cwd, dataDir, provider: provider([ask(),
    ScriptedModelProvider.toolCall("write_file", { path: "must-not-exist.txt", content: "denied" }), ScriptedModelProvider.text("write denied")], []) });
  deps.chatHost = host;
  try {
    input.end("implement target\nblue\ndeny\n/quit\n");
    expect((await runCommand(["chat", cwd], deps)).exitCode).toBe(0);
    const session = (await deps.store.listSessions())[0]!;
    expect((await deps.store.listMessages(session.id)).filter(message => message.askId !== undefined).map(message => message.content)).toEqual(["[user reply to your question]\nblue"]);
    const approvals = await deps.events.list(session.id); expect(approvals.some(event => event.type === "approval.resolved" && event.payload.value === "deny")).toBe(true);
    const { access } = await import("node:fs/promises"); await expect(access(join(cwd, "must-not-exist.txt"))).rejects.toThrow();
  } finally { host.close(); await deps.close?.(); }
});

it("actual CLI restart continues a question after a committed write and retains its file and tool summary", async () => {
  const cwd = await root(), dataDir = await root();
  const first = await createDefaultDeps({ cwd, dataDir, provider: provider([
    ScriptedModelProvider.toolCall("write_file", { path: "app.txt", content: "actual edited file\n" }), ask()], []) });
  let session!: Session;
  try {
    const host = terminal(["implement target"], [], [undefined]);
    first.chatHost = { ...host, beginTurn: () => ({ approve: async () => "allow" as const, ask: async () => undefined }) };
    expect((await runCommand(["chat", cwd], first)).exitCode).toBe(1);
    session = (await first.store.listSessions())[0]!;
    expect(await readFile(join(cwd, "app.txt"), "utf8")).toBe("actual edited file\n");
  } finally { await first.close?.(); }
  const second = await createDefaultDeps({ cwd, dataDir, provider: provider([ScriptedModelProvider.text("done")], []) });
  try {
    const host = terminal(["/quit"], [], ["blue"]); second.chatHost = host;
    const result = await runCommand(["chat", cwd, "--resume", session.id], second);
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(host.output.join("\n")).toContain("files changed: app.txt"); expect(host.output.join("\n")).toContain("tool calls: 1");
    expect(await second.store.listTurns(session.id)).toHaveLength(1); expect(await readFile(join(cwd, "app.txt"), "utf8")).toBe("actual edited file\n");
  } finally { await second.close?.(); }
});

it("keeps a corrected terminal answer on the original turn instead of starting another task", async () => {
  const cwd = await root(), dataDir = await root(), requests: ModelRequest[] = [];
  const input = new PassThrough(), output = new PassThrough();
  const host = createTerminalChatHost({ input, output, error: output });
  const deps = await createDefaultDeps({ cwd, dataDir, provider: provider([ask(), ScriptedModelProvider.text("done")], requests) });
  deps.chatHost = host;
  try {
    input.end(`implement target\n${"x".repeat(64_001)}\nblue\n/quit\n`);
    expect((await runCommand(["chat", cwd], deps)).exitCode).toBe(0);
    const session = (await deps.store.listSessions())[0]!;
    const turns = await deps.store.listTurns(session.id);
    expect(turns.map(turn => turn.status)).toEqual(["completed"]);
    expect((await deps.store.listMessages(session.id)).filter(message => message.role === "user")
      .map(message => message.content)).toEqual(["implement target", "[user reply to your question]\nblue"]);
    expect(await deps.askUserStore!.listPending(session.id)).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(output.read().toString().match(/answer> /g)).toHaveLength(2);
  } finally { host.close(); await deps.close?.(); }
});

it("keeps the same question at EOF after invalid input and retries an invalid answer on restart", async () => {
  const cwd = await root(), dataDir = await root(), requests: ModelRequest[] = [];
  const run = async (lines: string, sessionId?: Session["id"]) => {
    const input = new PassThrough(), output = new PassThrough();
    const host = createTerminalChatHost({ input, output, error: output });
    const deps = await createDefaultDeps({ cwd, dataDir,
      provider: provider([sessionId ? ScriptedModelProvider.text("done") : ask()], requests) });
    deps.chatHost = host;
    try {
      input.end(lines);
      const result = await runCommand(["chat", cwd, ...(sessionId ? ["--resume", sessionId] : [])], deps);
      const session = (await deps.store.listSessions())[0]!;
      return { result, session, log: output.read().toString(), turns: await deps.store.listTurns(session.id),
        pending: await deps.askUserStore!.listPending(session.id), replies: (await deps.store.listMessages(session.id)).filter(m => m.askId) };
    } finally { host.close(); await deps.close?.(); }
  };
  const first = await run("implement target\nbad\0answer\n");
  expect(first.result.exitCode).toBe(1);
  expect(first.log).toContain("status: waiting_for_user");
  expect(first.pending).toHaveLength(1);
  expect(first.replies).toHaveLength(0);
  expect(requests).toHaveLength(1);
  const second = await run("bad\0answer\n  green  \n/quit\n", first.session.id);
  expect(second.result.exitCode).toBe(0);
  expect(second.turns).toMatchObject([{ id: first.turns[0]!.id, status: "completed" }]);
  expect(second.replies).toMatchObject([{ askId: first.pending[0]!.id, content: "[user reply to your question]\n  green  " }]);
  expect(second.pending).toHaveLength(0);
  expect(requests).toHaveLength(2);
});

it("still enforces the original line limit at session.answer without terminal checks", async () => {
  const cwd = await root(), dataDir = await root();
  const deps = await createDefaultDeps({ cwd, dataDir, provider: provider([ask()], []) });
  try {
    const result = await runCommand(["run", cwd, "implement target"], deps);
    expect(result.lines).toContain("status: waiting_for_user");
    const session = (await deps.store.listSessions())[0]!;
    const pending = (await deps.askUserStore!.listPending(session.id))[0]!;
    const answer = (text: string) => deps.rpc.request("session.answer", {
      sessionId: session.id, turnId: pending.turnId, askId: pending.id, text,
    });
    const exact = "/docs/" + "x".repeat(63_994);
    for (const invalid of ["   ", "bad\0answer", exact + " "]) {
      await expect(answer(invalid)).rejects.toMatchObject({
        info: { code: "INTERNAL_ERROR", message: "question answer must contain 1–64000 text characters" },
      });
    }
    await expect(answer(exact)).resolves.toMatchObject({ resumed: true });
    expect((await deps.askUserStore!.get(pending.id))!.answerText).toBe(exact);
  } finally { await deps.close?.(); }
});
