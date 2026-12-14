import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertToolProtocol, type ModelProvider } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { afterEach, expect, it, vi } from "vitest";
import { createDefaultDeps } from "./main.js";
import { runCommand } from "./commands.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 8 })));
});

const before = "exports.port = 3000;\n";
const after = "exports.port = 8080;\n";
const external = "exports.port = 3001;\n";
const inspections: [string, Record<string, unknown>][] = [
  ["read_file", { path: "config.cjs", versioned: true, offset: 1, limit: 1 }],
  ["repo_tree", { path: ".", depth: 1 }],
  ["search_files", { pattern: "*.cjs" }],
  ["grep_search", { pattern: "exports.port", literal: true }],
  ["read_file", { path: "config.cjs", versioned: true }],
];
const scan = inspections.slice(-3).map(([name]) => name);

// Same deterministic model for both arms. It does not know which policy was
// selected. A progress observation, if followed, must still lead to a real
// conditional edit using the read receipt, a host decision and a project check.
async function run(policy: string, mode: "follow" | "ignore" | "deny" | "changed" = "follow", period = 3) {
  const steps = inspections.slice(-period);
  vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "read-cycle-")));
  roots.push(cwd);
  await writeFile(join(cwd, "config.cjs"), before);
  const feedback: number[] = [], decisions: string[] = [];
  let calls = 0, edited = false;
  const provider: ModelProvider = {
    id: "offline-cycle",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      calls++;
      const trusted = request.system?.split("\n\n---\n\n").find(block => block.startsWith("[context trust=trusted source=system]"));
      const hint = trusted?.includes("Repeated inspection cycle:");
      if (hint) feedback.push(calls);
      if (edited) {
        yield* ScriptedModelProvider.text("Check the requested port.");
      } else if (hint && mode !== "ignore") {
        const receipt = JSON.parse(request.messages.at(-1)!.content);
        expect(receipt).toMatchObject({ content: before, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
        edited = true;
        yield* ScriptedModelProvider.toolCall("edit_file", {
          path: "config.cjs", expectedSha256: receipt.sha256, oldText: receipt.content, newText: after,
        });
      } else {
        if (calls === period + 1 && mode === "changed") await writeFile(join(cwd, "config.cjs"), external);
        yield* ScriptedModelProvider.toolCall(...steps[(calls - 1) % period]!);
      }
    } }),
  };
  const deps = await createDefaultDeps({ cwd, provider, maxIterationsPerTurn: 2 * period + 3,
    task: { id: "port", goal: "Set the exported port to 8080", completionPolicy: { requiresVerification: true },
      verification: [{ kind: "command", command: process.execPath, args: ["-e", "if (require('./config.cjs').port !== 8080) process.exit(1)"] }] },
  });
  deps.runHost = { async approve(request) {
    decisions.push(request.action);
    return mode === "deny" ? "deny" : "allow";
  } };
  try {
    const result = await runCommand(["run", cwd, "Set the exported port to 8080 and verify it."], deps);
    const session = (await deps.store.listSessions())[0]!;
    const events = await deps.events.list(session.id);
    const tools = events.filter(e => e.type === "tool.requested").map(e => e.payload.name);
    const verified = events.some(e => e.type === "verification.step_completed" && e.payload.passed === true);
    const recoveries = events.filter(e => e.type === "retry.stallRecovery").length;
    const source = await readFile(join(cwd, "config.cjs"), "utf8");
    return { result, calls, feedback, tools, recoveries, decisions, verified, source };
  } finally { await deps.close?.(); }
}

it.each([3, 4, 5])("gives the CLI one chance to leave a %i-step cycle within the same budget", async period => {
  const cycle = inspections.slice(-period).map(([name]) => name);
  const budget = 2 * period + 3;
  const baseline = await run("coding-v2", "follow", period);
  expect(baseline).toMatchObject({ calls: budget, feedback: [], tools: [...cycle, ...cycle, ...cycle.slice(0, 3)],
    recoveries: 0, result: { exitCode: 1 }, verified: false, source: before });
  expect(baseline.result.lines.join("\n")).toContain(`maxIterationsPerTurn (${budget})`);
  const challenger = await run("coding-v2-progress", "follow", period);
  expect(challenger).toMatchObject({ calls: budget - 1, feedback: [budget - 2], tools: [...cycle, ...cycle, "edit_file"],
    recoveries: 0, result: { exitCode: 0 }, verified: true, source: after });
  expect(challenger.result.lines).toContain("grade: verified_complete");
  expect(challenger.decisions).toEqual(["edit", "exec"]);
});

it("does not nudge when an external writer changes the second scan", async () => {
  const changed = await run("coding-v2-progress", "changed");
  expect(changed).toMatchObject({ feedback: [], tools: [...scan, ...scan, ...scan],
    decisions: [], verified: false, source: external });
});

it("does not replay, buy more iterations or manufacture verification when the model ignores the observation", async () => {
  const result = await run("coding-v2-progress", "ignore");
  expect(result).toMatchObject({ calls: 9, feedback: [7], tools: [...scan, ...scan, ...scan], recoveries: 0,
    decisions: [], result: { exitCode: 1 }, verified: false, source: before });
  expect(result.result.lines.join("\n")).toContain("maxIterationsPerTurn (9)");
});

it("leaves the file and verification gate intact if the prompted edit is denied", async () => {
  const denied = await run("coding-v2-progress", "deny");
  expect(denied).toMatchObject({ feedback: [7], tools: [...scan, ...scan, "edit_file"],
    result: { exitCode: 1 }, verified: false, source: before });
  expect(denied.decisions.filter(action => action === "edit")).toHaveLength(1);
  expect(denied.result.lines).not.toContain("grade: verified_complete");
});

it.each(["coding-v2", "coding-v2-progress"])("reopens a used %s chat only under the same frozen policy", async original => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "read-cycle-resume-")));
  roots.push(cwd);
  const dataDir = join(cwd, "session-data");
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("saved answer")]);
  let id: string | undefined;
  async function open(policy: string) {
    vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
    const deps = await createDefaultDeps({ cwd, dataDir, provider });
    try {
      const input = id ? ["/quit"] : ["first task", "/quit"];
      deps.chatHost = { async readMessage() { return input.shift(); }, write() {}, endTurn() {},
        beginTurn() { return { async approve() { return "deny"; } }; } };
      const result = await runCommand(["chat", cwd, ...(id ? ["--resume", id] : [])], deps);
      id ??= (await deps.store.listSessions())[0]!.id;
      return result;
    } finally { await deps.close?.(); }
  }
  expect((await open(original)).exitCode).toBe(0);
  for (const other of ["coding-v1", original === "coding-v2" ? "coding-v2-progress" : "coding-v2"]) {
    const rejected = await open(other);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.lines.join("\n")).toMatch(/CONFIG_DRIFT_REJECTED|config drifted/iu);
  }
  expect((await open(original)).exitCode).toBe(0);
  expect(provider.calls).toHaveLength(1);
});
