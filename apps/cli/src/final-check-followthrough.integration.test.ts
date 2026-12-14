import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

const goal = "Reproduce the failing suite, then fix invoice.cjs without changing the tests.";
const before = "exports.total = (price, qty) => price + qty;\n";
const after = before.replace("+", "*");
const test = [
  "const {total} = require('../invoice.cjs');",
  "require('node:fs').appendFileSync('suite-runs.txt', String(total(12, 3)) + '\\n');",
  "require('node:assert/strict').equal(total(12, 3), 36);",
].join("\n");

// The same model in both arms. Reproduce first; only defer a redundant
// manual repeat when the host identifies the exact configured stop check.
async function run(policy: string, mode: "normal" | "deny" | "fail" | "other" | "manual" | "none" = "normal") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "invoice-handoff-")));
  roots.push(cwd);
  await mkdir(join(cwd, "test"));
  const suite = join(cwd, "test", "invoice.test.cjs");
  await writeFile(suite, test);
  await writeFile(join(cwd, "invoice.cjs"), before);
  const command = mode === "other" ? "node --test test/invoice.test.cjs" : "node --test";
  const prompt = mode === "manual" ? goal + " Run the suite yourself after editing, too." : goal;
  const approvals: string[] = [], hints: number[] = [];
  let calls = 0;
  const provider: ModelProvider = {
    id: "offline-invoice",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      calls++;
      const feedback = request.system?.split("\n\n---\n\n")
        .find(block => block.startsWith("[context trust=trusted source=system]"))?.includes("Final check overlap:");
      if (feedback) hints.push(calls);
      const last = request.messages.at(-1)!;
      if (calls === 1) {
        yield* ScriptedModelProvider.toolCall("exec", { command: "node --test" });
      } else if (calls === 2) {
        expect(last.content).toMatch(/^\[failed\] /u);
        expect(JSON.parse(last.content.slice(9)).output.exitCode).toBe(1);
        yield* ScriptedModelProvider.toolCall("read_file", { path: "invoice.cjs", versioned: true });
      } else if (calls === 3) {
        const receipt = JSON.parse(last.content);
        expect(receipt.content).toBe(before);
        yield* ScriptedModelProvider.toolCall("edit_file", {
          path: "invoice.cjs", expectedSha256: receipt.sha256,
          oldText: before, newText: mode === "fail" ? before.replace("+", "-") : after,
        });
      } else if (calls === 4 && (!feedback || request.messages.some(m => m.role === "user" && m.content.includes("Run the suite yourself")))) {
        yield* ScriptedModelProvider.toolCall("exec", { command: "node --test" });
      } else {
        yield* ScriptedModelProvider.text("Updated the calculation. Final verification is pending.");
      }
    } }),
  };
  vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
  const deps = await createDefaultDeps({ cwd, provider, maxIterationsPerTurn: 8,
    ...(mode === "none" ? {} : { task: { id: "cli-coding", goal: prompt, verification: [{ kind: "command", command }] } }) });
  deps.runHost = { async approve(request) {
    approvals.push(request.action);
    return mode === "deny" && request.action === "exec" && approvals.includes("edit") ? "deny" : "allow";
  } };
  try {
    const result = await runCommand(["run", cwd, prompt], deps);
    const session = (await deps.store.listSessions())[0]!;
    const events = await deps.events.list(session.id);
    const checks = events.filter(e => e.type === "verification.step_completed").map(e => e.payload.passed);
    const runs = (await readFile(join(cwd, "suite-runs.txt"), "utf8")).trim().split("\n");
    const file = await readFile(join(cwd, "invoice.cjs"), "utf8");
    expect(await readFile(suite, "utf8")).toBe(test);
    return { calls, hints, runs, file, approvals, checks, result };
  } finally { await deps.close?.(); }
}

it("preserves the red reproduction and approved final check, without a redundant green rerun", async () => {
  const baseline = await run("coding-v2");
  expect(baseline).toMatchObject({ calls: 5, hints: [], runs: ["15", "36", "36"], file: after,
    approvals: ["exec", "edit", "exec", "exec"], checks: [true], result: { exitCode: 0 } });
  const challenger = await run("coding-v2-handoff");
  expect(challenger).toMatchObject({ calls: 4, hints: [4], runs: ["15", "36"], file: baseline.file,
    approvals: ["exec", "edit", "exec"], checks: [true], result: { exitCode: 0 } });
  for (const arm of [baseline, challenger]) expect(arm.result.lines).toContain("grade: verified_complete");
});

it.each(["other", "manual"] as const)("keeps distinct or explicitly requested checks: %s", async mode => {
  const result = await run("coding-v2-handoff", mode);
  expect(result).toMatchObject({ calls: 5, hints: mode === "manual" ? [4] : [],
    runs: ["15", "36", "36"], file: after, checks: [true], result: { exitCode: 0 } });
});

it("does not delegate verification to an absent gate", async () => {
  const result = await run("coding-v2-handoff", "none");
  expect(result).toMatchObject({ calls: 5, hints: [], runs: ["15", "36"], file: after,
    approvals: ["exec", "edit", "exec"], checks: [] });
  expect(result.result.lines).not.toContain("grade: verified_complete");
});

it.each(["deny", "fail"] as const)("cannot turn a denied or failing check into success: %s", async mode => {
  const result = await run("coding-v2-handoff", mode);
  expect(result.hints).toEqual([4]);
  expect(result.checks.length).toBeGreaterThan(0);
  expect(result.checks).not.toContain(true);
  expect(result.runs).toEqual(mode === "deny" ? ["15"] : ["15", "9", "9", "9"]);
  expect(result.result.exitCode).toBe(1);
  expect(result.result.lines).not.toContain("grade: verified_complete");
});
