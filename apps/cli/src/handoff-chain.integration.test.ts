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

const goal = "Reproduce the failing suite, then repair both invoice.cjs and shipping.cjs. Leave the tests unchanged.";
const before = "exports.total = (price, qty) => price + qty;\n";
const after = before.replace("+", "*");
const test = [
  "const a = require('./invoice.cjs').total(12, 3);",
  "const b = require('./shipping.cjs').total(3, 2);",
  "require('node:fs').appendFileSync('suite-runs.txt', a + ',' + b + '\\n');",
  "require('node:assert/strict').deepEqual([a,b], [36,6]);",
].join("\n");

// Same actor in each arm; it reads the actual hints and continues fulfilling
// both requirements even if an earlier edit already got a handoff hint.
async function run(policy: string, mode: "normal" | "deny" | "fail" | "manual" = "normal") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "handoff-chain-cli-")));
  roots.push(cwd);
  const files = ["invoice.cjs", "shipping.cjs"];
  for (const file of files) await writeFile(join(cwd, file), before);
  await writeFile(join(cwd, "invoice.test.cjs"), test);
  const prompt = mode === "manual" ? goal + " Repeat the suite yourself after editing." : goal;
  const approvals: string[] = [], hints: number[] = [];
  let calls = 0;
  const provider: ModelProvider = {
    id: "offline-pair",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      calls++;
      const hint = request.system?.split("\n\n---\n\n")
        .find(block => block.startsWith("[context trust=trusted source=system]"))?.includes("Final check overlap:");
      if (hint) hints.push(calls);
      if (calls === 1) yield* ScriptedModelProvider.toolCall("exec", { command: "node --test" });
      else if (calls === 2 || calls === 4) yield* ScriptedModelProvider.toolCall("read_file", { path: files[(calls - 2) / 2]!, versioned: true });
      else if (calls === 3 || calls === 5) {
        const receipt = JSON.parse(request.messages.at(-1)!.content);
        expect(receipt.content).toBe(before);
        yield* ScriptedModelProvider.toolCall("edit_file", {
          path: files[(calls - 3) / 2]!, expectedSha256: receipt.sha256, oldText: before,
          newText: mode === "fail" && calls === 5 ? before.replace("+", "-") : after,
        });
      } else if (calls === 6 && (!hint || request.messages.some(m => m.role === "user" && m.content.includes("Repeat the suite yourself")))) {
        yield* ScriptedModelProvider.toolCall("exec", { command: "node --test" });
      } else yield* ScriptedModelProvider.text("Final verification pending.");
    } }),
  };
  vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
  const deps = await createDefaultDeps({ cwd, provider, maxIterationsPerTurn: 10,
    task: { id: "cli-coding", goal: prompt, verification: [{ kind: "command", command: "node --test" }] } });
  deps.runHost = { async approve(request) {
    approvals.push(request.action);
    return mode === "deny" && request.action === "exec" && approvals.filter(a => a === "edit").length === 2 ? "deny" : "allow";
  } };
  try {
    const result = await runCommand(["run", cwd, prompt], deps);
    const session = (await deps.store.listSessions())[0]!;
    const events = await deps.events.list(session.id);
    const checks = events.filter(e => e.type === "verification.step_completed").map(e => e.payload.passed);
    expect(await readFile(join(cwd, "invoice.test.cjs"), "utf8")).toBe(test);
    const final = await Promise.all(files.map(file => readFile(join(cwd, file), "utf8")));
    const runs = (await readFile(join(cwd, "suite-runs.txt"), "utf8")).trim().split("\n");
    return { result, final, calls, hints, runs, approvals, checks };
  } finally { await deps.close?.(); }
}

it("preserves both edits and the formal verification while avoiding one redundant suite run", async () => {
  const baseline = await run("coding-v2-handoff");
  const challenger = await run("coding-v2-handoff-chain");
  expect(baseline).toMatchObject({ calls: 7, hints: [4], final: [after, after], runs: ["15,5", "36,6", "36,6"],
    approvals: ["exec", "edit", "edit", "exec", "exec"], checks: [true], result: { exitCode: 0 } });
  expect(challenger).toMatchObject({ calls: 6, hints: [4, 6], final: baseline.final, runs: ["15,5", "36,6"],
    approvals: ["exec", "edit", "edit", "exec"], checks: [true], result: { exitCode: 0 } });
  expect(baseline.result.lines).toContain("grade: verified_complete");
  expect(challenger.result.lines).toContain("grade: verified_complete");
});

it("keeps an explicitly requested manual repeat", async () => {
  const result = await run("coding-v2-handoff-chain", "manual");
  expect(result).toMatchObject({ calls: 7, hints: [4, 6], checks: [true], runs: ["15,5", "36,6", "36,6"], result: { exitCode: 0 } });
});

it.each(["deny", "fail"] as const)("cannot make an unapproved or failed verification pass: %s", async mode => {
  const result = await run("coding-v2-handoff-chain", mode);
  expect(result.hints).toEqual([4, 6]);
  expect(result.checks.length).toBeGreaterThan(0);
  expect(result.checks).not.toContain(true);
  expect(result.result.exitCode).toBe(1);
  expect(result.result.lines).not.toContain("grade: verified_complete");
  expect(result.runs).toEqual(mode === "deny" ? ["15,5"] : ["15,5", "36,1", "36,1", "36,1"]);
});
