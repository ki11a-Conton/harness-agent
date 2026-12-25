import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertToolProtocol, newToolCallId, type ModelEvent, type ModelProvider } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { afterEach, expect, it, vi } from "vitest";
import { runCommand } from "./commands.js";
import { createDefaultDeps } from "./main.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 8 })));
});
const reference = "exports.multiplier = 12;\n// " + "reference context ".repeat(180) + "\n";
const before = "exports.total = qty => qty * 1;\n";
const after = before.replace("1", "12");

function reads(paths: string[]): ModelEvent[] {
  const calls = paths.map(path => ({ id: newToolCallId(), name: "read_file", args: { path, versioned: true } }));
  return [{ type: "started", timestamp: 0 }, ...calls.map(toolCall => ({ type: "tool_call_delta" as const, toolCall, timestamp: 0 })),
    { type: "completed", result: { finishReason: "tool_calls", toolCalls: calls }, timestamp: 0 }];
}

async function run(policy: string, mode: "mixed" | "manual" | "complete" = "mixed") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "batch-read-cli-")));
  roots.push(cwd);
  const target = mode === "complete" ? "invoice.cjs" : "src/invoice.cjs";
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "reference.cjs"), reference);
  await writeFile(join(cwd, target), before);
  const check = `require('node:assert/strict').equal(require('./${target}').total(3),36);\n`;
  await writeFile(join(cwd, "check.cjs"), check);
  const goal = "Use the reference multiplier in invoice.cjs. If absent, look in src/invoice.cjs. Preserve reference and check."
    + (mode === "manual" ? " Read reference again after locating the invoice." : "");

  const approvals: string[] = [], hints: number[] = [], readPaths: string[] = [];
  const receipts = new Map<string, string>();
  let requests = 0, edited = false;
  const provider: ModelProvider = {
    id: "offline-pair",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      requests++;
      const hint = request.system?.split("\n\n---\n\n")
        .find(block => block.startsWith("[context trust=trusted source=system]"))?.includes("Partial read batch:");
      if (hint) hints.push(requests);
      for (const message of request.messages) if (message.role === "tool" && message.toolCallId) receipts.set(message.toolCallId, message.content);
      if (requests === 1) {
        const paths = ["reference.cjs", "invoice.cjs"];
        readPaths.push(...paths); yield* reads(paths); return;
      }
      const snapshots = [...receipts.values()].filter(content => content.startsWith("{"))
        .map(content => JSON.parse(content)).filter(value => typeof value.content === "string" && typeof value.sha256 === "string");
      const rate = snapshots.find(value => value.path === join(cwd, "reference.cjs"));
      const invoice = snapshots.find(value => value.path === join(cwd, target));
      expect(rate).toBeDefined();
      if (!invoice) {
        // Same actor in both arms: when some initial paths fail, by default
        // re-request the evidence batch with a known fallback. The bounded
        // host advice lets it preserve a complete, already visible sibling.
        const manual = request.messages.some(m => m.role === "user" && m.content.includes("Read reference again"));
        const paths = hint && !manual ? ["src/invoice.cjs"] : ["reference.cjs", "src/invoice.cjs"];
        readPaths.push(...paths); yield* reads(paths); return;
      }
      if (!edited) {
        const multiplier = /multiplier = (\d+)/u.exec(rate.content)?.[1];
        expect(multiplier).toBe("12");
        edited = true;
        yield* ScriptedModelProvider.toolCall("edit_file", { path: target, expectedSha256: invoice.sha256, oldText: "qty * 1", newText: "qty * " + multiplier });
        return;
      }
      yield* ScriptedModelProvider.text("Updated multiplier; verification pending.");
    } }),
  };
  vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
  const deps = await createDefaultDeps({ cwd, provider, maxIterationsPerTurn: 10,
    task: { id: "cli-coding", goal, verification: [{ kind: "command", command: "node check.cjs" }] } });
  deps.runHost = { async approve(request) { approvals.push(request.action); return "allow"; } };
  try {
    const result = await runCommand(["run", cwd, goal], deps);
    const session = (await deps.store.listSessions())[0]!;
    const events = await deps.events.list(session.id);
    const checks = events.filter(e => e.type === "verification.step_completed").map(e => e.payload.passed);
    expect(await readFile(join(cwd, "check.cjs"), "utf8")).toBe(check);
    expect(await readFile(join(cwd, "reference.cjs"), "utf8")).toBe(reference);
    const totalReadBytes = [...receipts.values()].reduce((sum, content) => {
      try { return typeof JSON.parse(content).content === "string" ? sum + Buffer.byteLength(content) : sum; }
      catch { return sum; }
    }, 0);
    return { requests, readPaths, approvals, hints, checks, result, totalReadBytes, final: await readFile(join(cwd, target), "utf8") };
  } finally { await deps.close?.(); }
}
it("reuses the successful sibling after a missing path with identical artifact and verifier", async () => {
  const base = await run("coding-v2");
  const candidate = await run("coding-v2-batch-recovery");
  expect(base).toMatchObject({ requests: 4, readPaths: ["reference.cjs", "invoice.cjs", "reference.cjs", "src/invoice.cjs"],
    approvals: ["edit", "exec"], checks: [true], hints: [], result: { exitCode: 0 }, final: after });
  expect(candidate).toMatchObject({ requests: 4, readPaths: ["reference.cjs", "invoice.cjs", "src/invoice.cjs"],
    approvals: base.approvals, checks: base.checks, hints: [2], result: { exitCode: 0 }, final: base.final });
  expect(base.totalReadBytes - candidate.totalReadBytes).toBeGreaterThan(3000);
  expect(candidate.result.lines).toContain("grade: verified_complete");
  expect(base.result.lines).toContain("grade: verified_complete");
});

it.each(["manual", "complete"] as const)("retains existing behavior for %s", async mode => {
  const base = await run("coding-v2", mode);
  const candidate = await run("coding-v2-batch-recovery", mode);
  expect(candidate).toMatchObject({ requests: base.requests, readPaths: base.readPaths, approvals: base.approvals,
    checks: [true], hints: mode === "manual" ? [2] : [], result: { exitCode: 0 }, final: base.final });
  expect(candidate.result.lines).toContain("grade: verified_complete");
});
