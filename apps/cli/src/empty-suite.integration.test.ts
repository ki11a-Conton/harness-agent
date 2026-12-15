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

const source = "exports.volume = (w, d, h) => w * d + h;\n";
const check = "require('node:assert/strict').equal(require('./volume.cjs').volume(2,3,4), 24, 'wrong volume');";
const goal = "Start with the default Node suite. Make a 2x3x4 box have volume 24. Keep tests intact.";

// In both arms, inspect the implementation after a coverage gap or a failed
// project check. Neither the policy name nor the system prompt drives action.
async function run(policy: string, mode: "fix" | "deny-smoke" | "deny-gate" | "ignore" | "broken" = "fix") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "empty-suite-")));
  roots.push(cwd);
  await writeFile(join(cwd, "volume.cjs"), source);
  await writeFile(join(cwd, "check.cjs"), check);
  const approvals: string[] = [], observations: unknown[] = [];
  let requests = 0, inspected = false;
  const provider: ModelProvider = {
    id: "offline-volume",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      requests++;
      assertToolProtocol(request.messages);
      if (requests === 1) {
        yield* ScriptedModelProvider.toolCall("exec", { command: "node", args: ["--test", "--test-reporter=tap"] });
        return;
      }
      const last = request.messages.filter(m => m.role === "tool").at(-1)!.content;
      const receipt = last.startsWith("{") ? JSON.parse(last) : undefined;
      if (receipt?.testObservation) observations.push(receipt.testObservation);
      if (!inspected && mode !== "ignore" && mode !== "deny-smoke" && (receipt?.testObservation?.passed === 0
          || (last.startsWith("[failed] ") && last.includes("wrong volume")))) {
        inspected = true;
        yield* ScriptedModelProvider.toolCall("read_file", { path: "volume.cjs", versioned: true });
      } else if (receipt?.content === source) {
        yield* ScriptedModelProvider.toolCall("edit_file", {
          path: "volume.cjs", oldText: source, expectedSha256: receipt.sha256,
          newText: source.replace("+", mode === "broken" ? "-" : "*"),
        });
      } else {
        yield* ScriptedModelProvider.text("No claim of success. The project check is pending.");
      }
    } }),
  };
  vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
  const deps = await createDefaultDeps({ cwd, provider, maxIterationsPerTurn: 8,
    task: { id: "cli-coding", goal, verification: [{ kind: "command", command: "node check.cjs" }] } });
  deps.runHost = { async approve(request) {
    approvals.push(request.action);
    if (mode === "deny-smoke" && approvals.length === 1) return "deny";
    if (mode === "deny-gate" && request.action === "exec" && approvals.includes("edit")) return "deny";
    return "allow";
  } };
  try {
    const result = await runCommand(["run", cwd, goal], deps);
    const session = (await deps.store.listSessions())[0]!;
    const events = await deps.events.list(session.id);
    const checks = events.filter(e => e.type === "verification.step_completed").map(e => e.payload.passed);
    const file = await readFile(join(cwd, "volume.cjs"), "utf8");
    expect(await readFile(join(cwd, "check.cjs"), "utf8")).toBe(check);
    return { requests, observations, approvals, checks, file, result };
  } finally { await deps.close?.(); }
}

const empty = { source: "node-test-stdout", tests: 0, passed: 0, skipped: 0 };
it("notices an empty smoke check before handoff without skipping approval or final verification", async () => {
  const base = await run("coding-v2");
  expect(base).toMatchObject({ requests: 5, observations: [], approvals: ["exec", "exec", "edit", "exec"],
    checks: [false, true], file: source.replace("+", "*"), result: { exitCode: 0 } });
  const next = await run("coding-v2-coverage");
  expect(next).toMatchObject({ requests: 4, observations: [empty], approvals: ["exec", "edit", "exec"],
    checks: [true], file: base.file, result: { exitCode: 0 } });
  for (const arm of [base, next]) expect(arm.result.lines).toContain("grade: verified_complete");
}, 30000);

it.each(["deny-smoke", "deny-gate", "broken"] as const)("cannot convert a denial or bad fix to success: %s", async mode => {
  const trace = await run("coding-v2-coverage", mode);
  expect(trace.observations).toEqual(mode === "deny-smoke" ? [] : [empty]);
  expect(trace.checks).not.toContain(true);
  expect(trace.result.exitCode).toBe(1);
  expect(trace.result.lines).not.toContain("grade: verified_complete");
  if (mode === "deny-smoke") expect(trace.file).toBe(source);
  if (mode === "broken") expect(trace.checks).toEqual([false, false, false]);
}, 30000);

it("does not launch, skip or grade checks on behalf of a model that ignores the observation", async () => {
  const base = await run("coding-v2", "ignore");
  const next = await run("coding-v2-coverage", "ignore");
  expect(base.observations).toEqual([]);
  expect(next.observations).toEqual([empty]);
  for (const arm of [base, next]) {
    expect(arm).toMatchObject({ checks: [false, false, false], file: source, approvals: ["exec", "exec", "exec", "exec"],
      requests: 4, result: { exitCode: 1 } });
    expect(arm.result.lines).not.toContain("grade: verified_complete");
  }
}, 30000);
