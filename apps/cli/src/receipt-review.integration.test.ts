import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertToolProtocol, type ModelProvider } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { afterEach, expect, it, vi } from "vitest";
import { runCommand } from "./commands.js";
import { createDefaultDeps } from "./main.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 8 })));
});

const before = "exports.total = (price, qty) => price + qty;\n// Keep this comment.\n";
const after = before.replace("+", "*");
const check = "require('node:assert/strict').equal(require('./invoice.cjs').total(12,3),36);\n";

async function run(policy: string, mode: "normal" | "manual" | "partial" | "deny" | "wrong" = "normal") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "receipt-cli-")));
  roots.push(cwd);
  await writeFile(join(cwd, "invoice.cjs"), before);
  await writeFile(join(cwd, "check.cjs"), check);
  const goal = "Repair invoice multiplication, preserving the comment and check."
    + (mode === "manual" ? " Read the updated file again after writing." : "");
  const approvals: string[] = [], hints: number[] = [], tools: string[] = [];
  let requests = 0;
  // Same decision rule in both policy arms. Only the newly admitted advisory
  // can remove a repeat read; the real host still owns all verification.
  const provider: ModelProvider = {
    id: "offline-pair",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      requests++;
      const hint = request.system?.split("\n\n---\n\n")
        .find(block => block.startsWith("[context trust=trusted source=system]"))?.includes("Exact edit receipt:");
      if (hint) hints.push(requests);
      if (requests === 1) {
        tools.push("read_file");
        yield* ScriptedModelProvider.toolCall("read_file", { path: "invoice.cjs", versioned: true,
          ...(mode === "partial" ? { offset: 1, limit: 1 } : {}) });
      } else if (requests === 2) {
        const read = JSON.parse(request.messages.at(-1)!.content);
        expect(read.content).toContain("price + qty");
        tools.push("edit_file");
        yield* ScriptedModelProvider.toolCall("edit_file", { path: "invoice.cjs", expectedSha256: read.sha256, oldText: "price + qty",
          newText: mode === "wrong" ? "price - qty" : "price * qty" });
      } else if (requests === 3 && (!hint || request.messages.some(m => m.role === "user" && m.content.includes("Read the updated file again")))) {
        tools.push("read_file");
        yield* ScriptedModelProvider.toolCall("read_file", { path: "invoice.cjs", versioned: true });
      } else yield* ScriptedModelProvider.text("Final verification pending.");
    } }),
  };
  vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
  const deps = await createDefaultDeps({ cwd, provider, maxIterationsPerTurn: 10,
    task: { id: "cli-coding", goal, verification: [{ kind: "command", command: "node check.cjs" }] } });
  deps.runHost = { async approve(request) {
    approvals.push(request.action);
    return mode === "deny" && request.action === "exec" ? "deny" : "allow";
  } };
  try {
    const result = await runCommand(["run", cwd, goal], deps);
    const session = (await deps.store.listSessions())[0]!;
    const events = await deps.events.list(session.id);
    const checks = events.filter(e => e.type === "verification.step_completed").map(e => e.payload.passed);
    expect(await readFile(join(cwd, "check.cjs"), "utf8")).toBe(check);
    return { requests, tools, approvals, hints, checks, result, final: await readFile(join(cwd, "invoice.cjs"), "utf8") };
  } finally { await deps.close?.(); }
}

it("removes one redundant read without changing the artifact or required check", async () => {
  const baseline = await run("coding-v2");
  const challenger = await run("coding-v2-receipt-review");
  expect(baseline).toMatchObject({ requests: 4, tools: ["read_file", "edit_file", "read_file"], approvals: ["edit", "exec"],
    hints: [], checks: [true], result: { exitCode: 0 }, final: after });
  expect(challenger).toMatchObject({ requests: 3, tools: ["read_file", "edit_file"], approvals: baseline.approvals,
    hints: [3], checks: [true], result: { exitCode: 0 }, final: baseline.final });
  for (const result of [baseline.result, challenger.result]) expect(result.lines).toContain("grade: verified_complete");
});

it.each(["manual", "partial"] as const)("retains the reread for %s", async mode => {
  const result = await run("coding-v2-receipt-review", mode);
  expect(result).toMatchObject({ requests: 4, tools: ["read_file", "edit_file", "read_file"],
    hints: mode === "manual" ? [3] : [], approvals: ["edit", "exec"], checks: [true], result: { exitCode: 0 }, final: after });
});

it.each(["deny", "wrong"] as const)("still cannot pass an unapproved or failed check: %s", async mode => {
  const result = await run("coding-v2-receipt-review", mode);
  expect(result.hints).toEqual([3]);
  expect(result.checks.length).toBeGreaterThan(0);
  expect(result.checks).not.toContain(true);
  expect(result.result.exitCode).toBe(1);
  expect(result.result.lines).not.toContain("grade: verified_complete");
});
