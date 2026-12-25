import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { newToolCallId } from "@ar/contracts";
import { DEFAULT_TOKEN_ESTIMATOR, type ContextPipelineBuildOptions } from "@ar/context";
import { expect, it } from "vitest";
import { resolveAgentPromptPolicy } from "./coding-prompt-policy.js";
import { DEFAULT_CONTEXT_BUDGET } from "./config.js";
import { hasExactEditReceipt, RECEIPT_REVIEW_ADVICE, RECEIPT_REVIEW_POLICY } from "./receipt-review.js";
import { WorkspaceContextPipeline } from "./workspace-context.js";

const cwd = resolve("virtual-workspace");
const path = "code.cjs";
const target = resolve(cwd, path);
const oldText = "x + y", newText = "x * y";
const before = "exports.fn = (x,y) => x + y;\n";
const after = before.replace(oldText, newText);
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const read = { path: target, content: before, sha256: sha(before), bytes: Buffer.byteLength(before) };
const edit = { path: target, sha256: sha(after), replacements: 1, diff: ["- " + before.trimEnd(), "+ " + after.trimEnd()] };
const readArgs = { path, versioned: true };
const editArgs = { path, oldText, newText, expectedSha256: sha(before) };
type History = NonNullable<ContextPipelineBuildOptions["messages"]>;
function pair(name: string, args: Record<string, unknown>, content: unknown): History {
  const id = newToolCallId();
  return [{ role: "assistant", content: "", toolCalls: [{ id, name, args }] },
    { role: "tool", content: typeof content === "string" ? content : JSON.stringify(content), toolCallId: id }];
}
const history = [...pair("read_file", readArgs, read), ...pair("edit_file", editArgs, edit)];

it("recognizes exact adjacent guarded edit, with literal replacement bytes", () => {
  expect(hasExactEditReceipt(cwd, history)).toBe(true);
  const literal = "$&$1$'";
  expect(hasExactEditReceipt(cwd, [...pair("read_file", readArgs, read), ...pair("edit_file",
    { ...editArgs, newText: literal }, { ...edit, sha256: sha(before.split(oldText).join(literal)) })])).toBe(true);
});

it.each([
  ["denied", readArgs, read, editArgs, "[denied] unavailable"],
  ["failed", readArgs, read, editArgs, "[failed] stale"],
  ["partial read", { ...readArgs, offset: 1 }, read, editArgs, edit],
  ["scoped read", { ...readArgs, scopeSymbol: "fn" }, read, editArgs, edit],
  ["incomplete result", readArgs, { ...read, bytes: read.bytes + 1 }, editArgs, edit],
  ["stale read digest", readArgs, { ...read, sha256: sha("other") }, editArgs, edit],
  ["wrong edit guard", readArgs, read, { ...editArgs, expectedSha256: sha("other") }, edit],
  ["wrong resulting digest", readArgs, read, editArgs, { ...edit, sha256: sha("other") }],
  ["wrong path", readArgs, read, { ...editArgs, path: "other.cjs" }, edit],
  ["wrong receipt path", readArgs, read, editArgs, { ...edit, path: resolve(cwd, "other.cjs") }],
  ["replace all", readArgs, read, { ...editArgs, replaceAll: true }, edit],
  ["ambiguous anchor", readArgs, { ...read, content: before + oldText, bytes: Buffer.byteLength(before + oldText), sha256: sha(before + oldText) },
    { ...editArgs, expectedSha256: sha(before + oldText) }, edit],
  ["no op", readArgs, read, { ...editArgs, newText: oldText }, { ...edit, sha256: sha(before) }],
  ["truncated diff", readArgs, read, editArgs, { ...edit, diff: ["- … [truncated] …"] }],
  ["omitted diff", readArgs, read, editArgs, { ...edit, diff: ["…20 line(s) added"] }],
  ["unbounded receipt", readArgs, read, editArgs, JSON.stringify(edit) + " ".repeat(16_384)],
  ["CRLF", readArgs, { ...read, content: before.replaceAll("\n", "\r\n"), bytes: read.bytes + 1, sha256: sha(before.replaceAll("\n", "\r\n")) },
    { ...editArgs, expectedSha256: sha(before.replaceAll("\n", "\r\n")) }, edit],
] as const)("declines %s", (_name, ra, ro, ea, eo) => {
  expect(hasExactEditReceipt(cwd, [...pair("read_file", ra, ro), ...pair("edit_file", ea, eo)])).toBe(false);
});

it("abstains on steering, intervening tools, duplicate ids, unmatched receipts, and batch calls", () => {
  const duplicate = history[0]!.toolCalls![0]!.id;
  for (const trace of [
    [...history.slice(0, 2), { role: "user", content: "new goal" }, ...history.slice(2)],
    [...history, ...pair("exec", { command: "git status" }, {})],
    [...history.slice(0, 3), { ...history[3]!, toolCallId: newToolCallId() }],
    [...history.slice(0, 2), { ...history[2]!, toolCalls: [{ ...history[2]!.toolCalls![0]!, id: duplicate }] },
      { ...history[3]!, toolCallId: duplicate }],
    [{ ...history[0]!, toolCalls: [...history[0]!.toolCalls!, ...history[2]!.toolCalls!] }, ...history.slice(1)],
  ] satisfies History[]) expect(hasExactEditReceipt(cwd, trace)).toBe(false);
});

it("adds fixed advice only on the selected primary with sufficient budget and no stale state", async () => {
  const policy = resolveAgentPromptPolicy(RECEIPT_REVIEW_POLICY)!;
  const base = resolveAgentPromptPolicy("coding-v2")!;
  expect(policy).toMatchObject({ readonlyWorker: base.readonlyWorker, writeWorker: base.writeWorker, receiptReviewAdvice: RECEIPT_REVIEW_ADVICE });
  expect(DEFAULT_TOKEN_ESTIMATOR.estimate(policy.primary + "\n\n" + RECEIPT_REVIEW_ADVICE)).toBeLessThanOrEqual(DEFAULT_CONTEXT_BUDGET.reserved.system);
  const discovery = { discover: async () => [] };
  const pipeline = new WorkspaceContextPipeline({ discovery, codingPromptVersion: policy.version, receiptReviewAdvice: policy.receiptReviewAdvice });
  const wrongPipeline = new WorkspaceContextPipeline({ discovery, codingPromptVersion: policy.version });
  const opts = { cwd, messages: history, priorBlocks: [], systemPrompt: policy.primary,
    budget: { maxTokens: 32000, reserved: { system: 1500, task: 2000, output: 2000 }, dynamic: 0 } };
  const [yes, worker, legacy, tight, wrong, later] = await Promise.all([
    pipeline.build(opts), pipeline.build({ ...opts, systemPrompt: policy.writeWorker }),
    pipeline.build({ ...opts, systemPrompt: base.primary }),
    pipeline.build({ ...opts, budget: { ...opts.budget, maxTokens: 6500 } }),
    wrongPipeline.build(opts), pipeline.build({ ...opts, messages: [...history, { role: "user", content: "revisit" }] }),
  ]);
  expect(yes.blocks[0]!.content).toContain(RECEIPT_REVIEW_ADVICE);
  expect(yes.blocks[0]!.content).not.toContain(oldText);
  expect(yes.blocks[0]!.content).not.toContain(read.sha256);
  expect(yes.blocks[0]!.content).not.toContain(path);
  for (const other of [worker, legacy, tight, wrong, later]) expect(other.blocks[0]!.content).not.toContain(RECEIPT_REVIEW_ADVICE);
});
