import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { newToolCallId } from "@ar/contracts";
import { DEFAULT_TOKEN_ESTIMATOR, type ContextPipelineBuildOptions } from "@ar/context";
import { expect, it } from "vitest";
import { resolveAgentPromptPolicy } from "./coding-prompt-policy.js";
import { DEFAULT_CONTEXT_BUDGET } from "./config.js";
import { BATCH_READ_RECOVERY_ADVICE, BATCH_READ_RECOVERY_POLICY, hasPartialReadBatch } from "./batch-read-recovery.js";
import { WorkspaceContextPipeline } from "./workspace-context.js";

type History = NonNullable<ContextPipelineBuildOptions["messages"]>;
const cwd = resolve("workspace");
const reference = resolve(cwd, "reference.cjs");
const missing = resolve(cwd, "invoice.cjs");
const sha = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const snapshot = (path: string, content = "const rate = 12;\n") => JSON.stringify({ path, content, sha256: sha(content), bytes: Buffer.byteLength(content) });
function failure(path: string) {
  return `[failed] ENOENT: no such file or directory, open '${path}'`;
}
function batch(paths = ["reference.cjs", "invoice.cjs"], outputs = [snapshot(reference), failure(missing)]): History {
  const calls = paths.map(path => ({ id: newToolCallId(), name: "read_file", args: { path, versioned: true } }));
  return [{ role: "assistant", content: "", toolCalls: calls }, ...calls.map((call, i) => ({
    role: "tool", content: outputs[i]!, toolCallId: call.id,
  }))];
}
const history = batch();

it("recognizes a complete mixed read batch by call id, independently of ordering", () => {
  expect(hasPartialReadBatch(cwd, history)).toBe(true);
  expect(hasPartialReadBatch(cwd, [history[0]!, history[2]!, history[1]!])).toBe(true);
  expect(hasPartialReadBatch(cwd, batch(["reference.cjs", "invoice.cjs", "c.cjs", "d.cjs"],
    [snapshot(reference, ""), failure(missing), snapshot(resolve(cwd, "c.cjs")), failure(resolve(cwd, "d.cjs"))]))).toBe(true);
  expect(hasPartialReadBatch(cwd, batch(undefined, [snapshot(reference), failure(missing) +
    '\nIf the parent directory exists, check the spelling with search_files {"mode":"similar"}. Inspect the candidates before reading one.']))).toBe(true);
});

it.each([
  ["all success", [snapshot(reference), snapshot(missing)]],
  ["all missing", [failure(reference), failure(missing)]],
  ["denied", [snapshot(reference), "[denied] unavailable"]],
  ["cancelled", [snapshot(reference), "[cancelled] no error detail"]],
  ["sandbox blocked", [snapshot(reference), "[failed] permission denied"]],
  ["unknown failure", [snapshot(reference), "[failed] EIO: failure"]],
  ["wrong failure path", [snapshot(reference), failure(reference)]],
  ["truncated", [snapshot(reference).slice(0, 20), failure(missing)]],
  ["wrong successful path", [snapshot(missing), failure(missing)]],
  ["wrong digest", [snapshot(reference).replace(sha("const rate = 12;\n"), sha("other")), failure(missing)]],
  ["wrong byte count", [snapshot(reference).replace('"bytes":17', '"bytes":18'), failure(missing)]],
  ["oversized", [snapshot(reference, "a".repeat(8193)), failure(missing)]],
] as const)("declines %s", (_name, outputs) => {
  expect(hasPartialReadBatch(cwd, batch(undefined, [...outputs]))).toBe(false);
});

it("declines partial/unversioned inputs, duplicate identities, intervening work and oversized batches", () => {
  const calls = history[0]!.toolCalls!;
  for (const trace of [
    [history[0]!, history[1]!],
    [history[0]!, history[1]!, { ...history[2]!, toolCallId: newToolCallId() }],
    [history[0]!, history[1]!, { ...history[2]!, toolCallId: calls[0]!.id }],
    [{ ...history[0]!, toolCalls: [calls[0]!, { ...calls[1]!, id: calls[0]!.id }] }, ...history.slice(1)],
    [{ ...history[0]!, toolCalls: [calls[0]!, { ...calls[1]!, name: "exec" }] }, ...history.slice(1)],
    [{ ...history[0]!, toolCalls: [calls[0]!, { ...calls[1]!, args: { ...calls[1]!.args, offset: 1 } }] }, ...history.slice(1)],
    [{ ...history[0]!, toolCalls: [calls[0]!, { ...calls[1]!, args: { ...calls[1]!.args, versioned: false } }] }, ...history.slice(1)],
    batch(["reference.cjs", "./reference.cjs"]),
    [...history, { role: "user", content: "new instructions" }],
    [...history, ...batch(["reference.cjs"], [snapshot(reference)])],
    batch(["a", "b", "c", "d", "e"], ["", "", "", "", ""]),
  ] satisfies History[]) expect(hasPartialReadBatch(cwd, trace)).toBe(false);
});

it("advice is bounded, frozen, primary-only, no path/text copy, and repriced", async () => {
  const policy = resolveAgentPromptPolicy(BATCH_READ_RECOVERY_POLICY)!;
  const base = resolveAgentPromptPolicy("coding-v2")!;
  expect(policy).toMatchObject({ readonlyWorker: base.readonlyWorker, writeWorker: base.writeWorker, batchReadRecoveryAdvice: BATCH_READ_RECOVERY_ADVICE });
  expect(DEFAULT_TOKEN_ESTIMATOR.estimate(policy.primary + "\n\n" + BATCH_READ_RECOVERY_ADVICE)).toBeLessThanOrEqual(DEFAULT_CONTEXT_BUDGET.reserved.system);
  const discovery = { discover: async () => [] };
  const pipeline = new WorkspaceContextPipeline({ discovery, codingPromptVersion: policy.version, batchReadRecoveryAdvice: policy.batchReadRecoveryAdvice });
  const noAdvice = new WorkspaceContextPipeline({ discovery, codingPromptVersion: policy.version });
  const opts = { cwd, messages: history, priorBlocks: [], systemPrompt: policy.primary,
    budget: { maxTokens: 32000, reserved: { system: 1500, task: 2000, output: 2000 }, dynamic: 0 } };
  const [yes, worker, legacy, tight, unfrozen, later] = await Promise.all([
    pipeline.build(opts), pipeline.build({ ...opts, systemPrompt: policy.writeWorker }),
    pipeline.build({ ...opts, systemPrompt: base.primary }),
    pipeline.build({ ...opts, budget: { ...opts.budget, maxTokens: 6500 } }),
    noAdvice.build(opts), pipeline.build({ ...opts, messages: [...history, { role: "user", content: "new goal" }] }),
  ]);
  expect(yes.blocks[0]!.content).toContain(BATCH_READ_RECOVERY_ADVICE);
  expect(yes.blocks[0]!.content).not.toContain("reference.cjs");
  expect(yes.blocks[0]!.content).not.toContain("invoice.cjs");
  expect(yes.blocks[0]!.content).not.toContain("const rate");
  for (const other of [worker, legacy, tight, unfrozen, later]) expect(other.blocks[0]!.content).not.toContain(BATCH_READ_RECOVERY_ADVICE);
});
