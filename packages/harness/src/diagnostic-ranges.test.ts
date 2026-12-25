import { newSessionId, newToolCallId, newTurnId, type Message } from "@ar/contracts";
import { expect, it } from "vitest";
import { resolveAgentPromptPolicy } from "./coding-prompt-policy.js";
import { WorkspaceContextPipeline } from "./workspace-context.js";

const error = (line: number, path = "src/rates.ts") => path + "(" + line + ",14): error TS2322: secret_text";
const report = error(91) + "\r\n" + error(1) + "\r\n" + error(91) + "\r\n" + error(92) + "\r\n";
type Entry = Pick<Message, "role" | "content" | "sessionId" | "turnId" | "toolCallId" | "toolCalls" | "verificationFailure">;

function history(stdout = report, extra = {}): Entry[] {
  const meta = { sessionId: newSessionId(), turnId: newTurnId() };
  const id = newToolCallId();
  return [
    { ...meta, role: "assistant", content: "", toolCalls: [{ id, name: "exec", args: { command: "private_command" } }] },
    { ...meta, role: "tool", toolCallId: id, verificationFailure: true, content: "[failed] " + JSON.stringify({
      error: "process exited 2", output: { stdout, stderr: "", exitCode: 2, truncated: false, ...extra },
    }) },
    { ...meta, role: "system", content: "[verification failed — attempt 1/3]\nPending." },
  ];
}

const pipeline = new WorkspaceContextPipeline({ discovery: { async discover() { return []; } }, diagnosticRanges: true });
const base = new WorkspaceContextPipeline({ discovery: { async discover() { return []; } } });
function build(messages: Entry[], agent = pipeline, version = "coding-v2-ranges", maxTokens = 32_000) {
  return agent.build({ messages, systemPrompt: resolveAgentPromptPolicy(version)!.primary, priorBlocks: [], cwd: "/fixture",
    budget: { maxTokens, reserved: { system: 1500, task: 2000, output: 2000 }, dynamic: 0 } });
}

it("prices a one-step untrusted numeric block, preserving the receipt, original order and frozen instructions", async () => {
  const trace = history();
  const original = structuredClone(trace);
  const [normal, hinted, old, tight] = await Promise.all([
    build(trace, base), build(trace), build(trace, pipeline, "coding-v2"), build(trace, pipeline, "coding-v2-ranges", 5800),
  ]);
  expect(normal.blocks).toHaveLength(1);
  expect(hinted.blocks[0]).toEqual(normal.blocks[0]);
  expect(old.blocks).toHaveLength(1);
  expect(tight.blocks).toHaveLength(1);
  const data = hinted.blocks[1]!;
  expect(data).toMatchObject({ source: "tool", trust: "untrusted", instructional: false, persistable: false, ephemeral: true,
    provenance: { toolId: "exec", trust: "untrusted" } });
  expect(JSON.parse(data.content)).toEqual({ diagnosticRanges: [{ startLine: 1, endLine: 1 }, { startLine: 90, endLine: 92 }] });
  expect(hinted.report.used - normal.report.used).toBe(pipeline.estimateTextTokens(data.content));
  expect(hinted.blocks.map(b => b.content).join("")).not.toMatch(/private_command|secret_text|src\/rates/u);
  expect(trace).toEqual(original);
  const stderr = await build(history("", { stderr: report }));
  expect(stderr.blocks).toEqual(hinted.blocks);
});

it("requires a matching combined primary and sufficient context, not just a ranges-capable launch", async () => {
  const mixed = new WorkspaceContextPipeline({ discovery: { async discover() { return []; } }, codingPromptVersion: "coding-v2-evidence" });
  const trace = history();
  const active = await build(trace, mixed, "coding-v2-evidence");
  expect(active.blocks[1]).toEqual((await build(trace)).blocks[1]);
  expect((await build(trace, mixed, "coding-v2-evidence", 5800)).blocks).toHaveLength(1);
  expect((await build(trace, pipeline, "coding-v2-evidence")).blocks).toHaveLength(1);
  for (const other of ["coding-v2", "coding-v2-ranges", "coding-v2-coverage"]) {
    expect((await build(trace, mixed, other)).blocks).toHaveLength(1);
  }
});

it("skips stale, unrelated, unpaired, manual and unavailable checks", async () => {
  const [ask, answer, gate] = history() as [Entry, Entry, Entry];
  const trace = [ask, answer, gate];
  for (const messages of [
    [], [ask, answer], [...trace, { ...gate, role: "user" as const }], [...trace, ask],
    [ask, { ...answer, verificationFailure: undefined }, gate], [ask, { ...answer, turnId: newTurnId() }, gate],
    [ask, { ...answer, sessionId: newSessionId() }, gate], [ask, { ...answer, toolCallId: newToolCallId() }, gate],
    [{ ...ask, toolCalls: [...ask.toolCalls!, ...ask.toolCalls!] }, answer, gate],
    [{ ...ask, toolCalls: [{ ...ask.toolCalls![0]!, name: "read_file" }] }, answer, gate],
    [ask, answer, { ...gate, content: "another system message" }],
  ]) expect((await build(messages)).blocks).toHaveLength(1);
  for (const content of ["[artifact: omitted]", "[denied] blocked", "[tool output blocked: injection]", "[failed] {bad"]) {
    expect((await build([ask, { ...answer, content }, gate])).blocks).toHaveLength(1);
  }
});

it("declines partial, mixed, unsafe or over-budget diagnostics rather than picking a subset", async () => {
  for (const stdout of [
    error(1), error(1) + "\n" + error(2), report + "progress", report + "[redacted]", report + error(100, "tests/rates.ts"),
    error(0) + "\n" + report, report + "x".repeat(16_384), Array.from({ length: 9 }, (_, i) => error(i * 20 + 1)).join("\n"),
    ...["../bad.ts", "/tmp/bad.ts", "node_modules/lib.ts", "test;run.ts", "C:\\a.ts", ".git/a.ts", "a/../b.ts"]
      .map(path => error(1, path) + "\n" + error(50, path)),
  ]) expect((await build(history(stdout))).blocks).toHaveLength(1);
  for (const extra of [{ exitCode: 0 }, { exitCode: null }, { truncated: true }, { stderr: report }, { diagnostics: { incomplete: true } }]) {
    expect((await build(history(report, extra))).blocks).toHaveLength(1);
  }
});
