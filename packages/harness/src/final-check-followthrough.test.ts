import { newToolCallId } from "@ar/contracts";
import type { ContextPipelineBuildOptions } from "@ar/context";
import { expect, it } from "vitest";
import { resolveAgentPromptPolicy } from "./coding-prompt-policy.js";
import { HANDOFF_ADVICE, HANDOFF_POLICY, HandoffContextPipeline, followsReproduction, handoffSuite } from "./final-check-followthrough.js";

const suite = "node --test";
const policy = resolveAgentPromptPolicy(HANDOFF_POLICY)!;
const task = { id: "billing", goal: "Fix invoice", verification: [{ kind: "command" as const, command: suite }] };
const config = { agentPromptPolicy: policy, task };
const hash = "a".repeat(64), updated = "b".repeat(64);
const path = "invoice.cjs";
type History = NonNullable<ContextPipelineBuildOptions["messages"]>;
function pair(name: string, args: Record<string, unknown>, content: string): History {
  const id = newToolCallId();
  return [{ role: "assistant", toolCalls: [{ name, args, id }], content: "" }, { role: "tool", toolCallId: id, content }];
}
const failure = '[failed] {"output":{"exitCode":1,"stdout":"untrusted-stdout","truncated":false}}';
const exec = pair("exec", { command: suite }, failure);
const read = pair("read_file", { path, versioned: true }, JSON.stringify({ sha256: hash, content: "untrusted-file" }));
const editArgs = { path, oldText: "1", newText: "2", expectedSha256: hash };
const receipt = JSON.stringify({ path, replacements: 1, sha256: updated, diff: ["untrusted-diff"] });
const edit = pair("edit_file", editArgs, receipt);
const history = [...exec, ...read, ...edit];

it("requires the opt-in, a single explicit supported check and the standard host", () => {
  expect(handoffSuite(config)).toBe(suite);
  expect(handoffSuite({ ...config, agentPromptPolicy: resolveAgentPromptPolicy("coding-v2") })).toBeUndefined();
  expect(handoffSuite({ ...config, agentPromptPolicy: { ...policy, handoffAdvice: undefined } })).toBeUndefined();
  expect(handoffSuite({ ...config, verification: { planner: () => [] } })).toBeUndefined();
  expect(handoffSuite({ ...config, managedCommands: { enabled: true } })).toBeUndefined();
  expect(handoffSuite({ ...config, task: { ...task, completionPolicy: { requiresNoSideEffects: true } } })).toBeUndefined();
  for (const checks of [[], [...task.verification, ...task.verification], [{ command: "node", args: ["--test"] }],
    [{ command: "node --test test/a.test.js" }], [{ command: "node --test && npm test" }], [{ command: "TEST=1 npm test" }]]) {
    expect(handoffSuite({ ...config, task: { ...task, verification: checks.map(c => ({ ...c, kind: "command" as const })) } })).toBeUndefined();
  }
});

it("requires a paired failure, versioned read and fresh edit; never a steer, batch or approximate command", () => {
  expect(followsReproduction(suite, history)).toBe(true);
  expect(followsReproduction(suite, [...read, ...exec, ...edit])).toBe(true);
  for (const args of [{ command: "npm test" }, { command: suite, cwd: "other" }, { command: suite, env: {} },
    { command: suite, timeoutMs: 120000 }, { command: suite, args: [] }]) {
    expect(followsReproduction(suite, [...pair("exec", args, failure), ...read, ...edit])).toBe(false);
  }
  for (const content of ["[denied] no", "[failed] invalid", failure.replace('":1,', '":0,'),
    failure.replace("false", "true"), failure + " ".repeat(16_384)]) {
    expect(followsReproduction(suite, [...pair("exec", { command: suite }, content), ...read, ...edit])).toBe(false);
  }
  for (const trace of [
    [...exec, ...read, { role: "user", content: "new goal" }, ...edit],
    [...exec, ...read, ...pair("edit_file", editArgs, "[denied] no")],
    [...exec, ...read, ...pair("edit_file", { ...editArgs, path: "other.cjs" }, receipt)],
    [...exec, ...read, ...pair("edit_file", editArgs, receipt.replace(updated, hash))],
    [...exec, ...read, edit[0]!, { ...edit[1]!, toolCallId: newToolCallId() }],
    [{ ...exec[0]!, toolCalls: [...exec[0]!.toolCalls!, ...read[0]!.toolCalls!] }, ...history.slice(1)],
    [...history, ...read],
  ]) expect(followsReproduction(suite, trace)).toBe(false);
});

it("adds only frozen text for the primary when there is room, with no shared session state", async () => {
  const pipeline = new HandoffContextPipeline({ discovery: { discover: async () => [] } }, config);
  const opts = { cwd: "/project", systemPrompt: policy.primary, priorBlocks: [], messages: history,
    budget: { maxTokens: 32000, reserved: { system: 1500, task: 2000, output: 2000 }, dynamic: 0 } };
  const [match, worker, tight, clean] = await Promise.all([pipeline.build(opts),
    pipeline.build({ ...opts, systemPrompt: policy.writeWorker }),
    pipeline.build({ ...opts, budget: { ...opts.budget, maxTokens: 6500 } }),
    pipeline.build({ ...opts, messages: [] })]);
  expect(match.blocks[0]!.content).toContain(HANDOFF_ADVICE);
  expect(match.blocks[0]!.content).not.toMatch(/untrusted-|invoice\.cjs|node --test/u);
  expect(match.report.used).toBeGreaterThan(clean.report.used);
  for (const other of [worker, tight, clean]) expect(other.blocks[0]!.content).not.toContain(HANDOFF_ADVICE);
});

// A multi-file repair can require several serialized read/edit pairs after
// one reproduction. Opt-in chain recognition must not broaden the old policy.
function filePair(file: string, prior = hash, next = updated): History {
  return [
    ...pair("read_file", { path: file, versioned: true }, JSON.stringify({ sha256: prior, content: "untrusted-file" })),
    ...pair("edit_file", { path: file, expectedSha256: prior, oldText: "1", newText: "2" }, JSON.stringify({ sha256: next, diff: ["untrusted-diff"] })),
  ];
}

it("recognizes up to four independent fresh edits after one failing suite only in the chain policy", () => {
  for (const count of [2, 3, 4]) {
    const trace = [...exec, ...Array.from({ length: count }, (_, i) => filePair(`file-${i}.cjs`)).flat()];
    expect(followsReproduction(suite, trace)).toBe(false);
    expect(followsReproduction(suite, trace, true)).toBe(true);
  }
  expect(followsReproduction(suite, history, true)).toBe(true);
});

it("declines over-limit chains, repeated paths, stale edits, failed receipts, steers and intervening checks", () => {
  const two = [...exec, ...filePair("first.cjs"), ...filePair("second.cjs")];
  for (const trace of [
    [...exec, ...Array.from({ length: 5 }, (_, i) => filePair(`file-${i}.cjs`)).flat()],
    [...exec, ...filePair("same.cjs"), ...filePair("same.cjs")],
    [...exec, ...filePair("single.cjs"), ...filePair("same.cjs", hash, hash)],
    [...exec, ...filePair("first.cjs"), ...filePair("second.cjs").slice(0, 3), { ...two.at(-1)!, content: "[denied] no" }],
    [...exec, ...filePair("first.cjs"), { role: "user", content: "new goal" }, ...filePair("second.cjs")],
    [...exec, ...filePair("first.cjs"), ...pair("exec", { command: "npm test" }, failure), ...filePair("second.cjs")],
    [...pair("exec", { command: suite, cwd: "other" }, failure), ...filePair("first.cjs"), ...filePair("second.cjs")],
    [...two.slice(0, -1), { ...two.at(-1)!, toolCallId: newToolCallId() }],
    [...two.slice(0, -1), { ...two.at(-1)!, content: JSON.stringify({ sha256: updated, diff: "invalid" }) }],
  ] satisfies History[]) expect(followsReproduction(suite, trace, true)).toBe(false);
});

it("only the frozen chain policy adds the bounded multi-file advice with ordinary budget and host", async () => {
  const chain = resolveAgentPromptPolicy("coding-v2-handoff-chain")!;
  const chainConfig = { ...config, agentPromptPolicy: chain };
  expect(handoffSuite(chainConfig)).toBe(suite);
  expect(handoffSuite({ ...chainConfig, managedCommands: { enabled: true } })).toBeUndefined();
  expect(handoffSuite({ ...chainConfig, task: { ...task, completionPolicy: { requiresVerification: false } } })).toBeUndefined();
  const deps = { discovery: { discover: async () => [] } };
  const pipeline = new HandoffContextPipeline(deps, chainConfig);
  const legacy = new HandoffContextPipeline(deps, config);
  const messages = [...exec, ...filePair("source-a.cjs"), ...filePair("source-b.cjs")];
  const opts = { cwd: "/project", systemPrompt: chain.primary, priorBlocks: [], messages,
    budget: { maxTokens: 32000, reserved: { system: 1500, task: 2000, output: 2000 }, dynamic: 0 } };
  const [match, worker, wrong, tight, old] = await Promise.all([
    pipeline.build(opts), pipeline.build({ ...opts, systemPrompt: chain.writeWorker }),
    pipeline.build({ ...opts, systemPrompt: policy.primary }),
    pipeline.build({ ...opts, budget: { ...opts.budget, maxTokens: 6500 } }),
    legacy.build({ ...opts, systemPrompt: policy.primary }),
  ]);
  expect(match.blocks[0]!.content).toContain(HANDOFF_ADVICE);
  expect(match.blocks[0]!.content).not.toMatch(/source-[ab]\.cjs|untrusted-|node --test/u);
  for (const other of [worker, wrong, tight, old]) expect(other.blocks[0]!.content).not.toContain(HANDOFF_ADVICE);
});
