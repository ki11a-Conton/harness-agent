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

const goal = "Match the configured export format. Change format.cjs only, not the tests.";
const targets = ["compat/format.test.cjs", "current/format.test.cjs"];
const fixture = (separator: string) => [
  "const assert = require('node:assert/strict');",
  "const {format} = require('../format.cjs');",
  `assert.equal(format(['left', 'right']), 'left${separator}right');`,
  "",
].join("\n");
const source = (separator: string) => `exports.format = values => values.join('${separator}');\n`;

// Neither the goal nor the policy says which separator is correct. Both
// arms use the same model: inspect the named candidate (first on a tie),
// derive the delimiter from the assertion, then edit against a fresh hash.
async function run(policy: string, mode: "normal" | "deny" | "ignore" = "normal", target = 1) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "verify-focus-")));
  roots.push(cwd);
  const command = "node --test " + targets[target];
  await writeFile(join(cwd, "format.cjs"), source(" "));
  for (const [i, file] of targets.entries()) {
    await mkdir(join(cwd, file.split("/")[0]!));
    await writeFile(join(cwd, file), fixture(i === 0 ? "," : "|"));
  }
  const reads: string[] = [], approvals: string[] = [];
  let calls = 0, marker: number | undefined, separator: string | undefined;
  const provider: ModelProvider = {
    id: "offline-focus",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      expect(request.system).not.toContain(command);
      const last = request.messages.at(-1)!;
      calls++;
      if (calls === 1) {
        expect(last.content).toBe(goal);
        yield* ScriptedModelProvider.toolCall("search_files", { pattern: "*.test.cjs", includeSummary: true });
      } else if (calls === 2) {
        const { hits, summary } = JSON.parse(last.content);
        expect([...hits].sort()).toEqual(targets);
        expect(summary).toMatchObject({ complete: true, limitReached: false });
        marker = summary.verificationTargetIndex;
        if (marker !== undefined) expect(hits[marker]).toBe(targets[target]);
        const candidate = mode === "ignore" || marker === undefined ? [...hits].sort()[0] : hits[marker];
        reads.push(candidate);
        yield* ScriptedModelProvider.toolCall("read_file", { path: candidate });
      } else if (calls === 3 || calls === 7) {
        separator = /'left([,|])right'/u.exec(last.content)?.[1];
        expect(separator).toBeDefined();
        yield* ScriptedModelProvider.toolCall("read_file", { path: "format.cjs", versioned: true });
      } else if (calls === 4 || calls === 8) {
        const receipt = JSON.parse(last.content);
        yield* ScriptedModelProvider.toolCall("edit_file", {
          path: "format.cjs", expectedSha256: receipt.sha256, oldText: receipt.content, newText: source(separator!),
        });
      } else if (calls === 6 && mode !== "deny") {
        // After a failed host check, read the remaining test, not a guessed fix.
        const other = targets.find(path => !reads.includes(path))!;
        reads.push(other);
        yield* ScriptedModelProvider.toolCall("read_file", { path: other });
      } else {
        yield* ScriptedModelProvider.text("Check the export format.");
      }
    } }),
  };
  vi.stubEnv("HARNESS_AGENT_PROMPT", policy);
  const deps = await createDefaultDeps({ cwd, provider, maxIterationsPerTurn: 10,
    task: { id: "cli-coding", goal, verification: [{ kind: "command", command }] } });
  deps.runHost = { async approve(request) {
    approvals.push(request.action);
    return mode === "deny" && request.action === "exec" ? "deny" : "allow";
  } };
  try {
    const result = await runCommand(["run", cwd, goal], deps);
    const session = (await deps.store.listSessions())[0]!;
    const events = await deps.events.list(session.id);
    const checks = events.filter(e => e.type === "verification.step_completed").map(e => e.payload.passed);
    const edits = events.filter(e => e.type === "tool.requested" && e.payload.name === "edit_file").length;
    const files = await Promise.all([...targets, "format.cjs"].map(path => readFile(join(cwd, path), "utf8")));
    expect(files).toEqual([fixture(","), fixture("|"), source(target === 0 ? "," : "|")]);
    return { result, calls, marker, reads, checks, approvals, edits };
  } finally { await deps.close?.(); }
}

it("finds the configured assertion before the first edit, with the same actual CLI check", async () => {
  const baseline = await run("coding-v2");
  expect(baseline).toMatchObject({ calls: 9, marker: undefined, reads: targets, edits: 2,
    checks: [false, true], result: { exitCode: 0 } });
  expect(baseline.result.lines).toContain("grade: verified_complete");
  const focus = await run("coding-v2-focus");
  expect(focus).toMatchObject({ calls: 5, marker: expect.any(Number), reads: [targets[1]], edits: 1,
    checks: [true], approvals: ["edit", "exec"], result: { exitCode: 0 } });
  expect(focus.result.lines).toContain("grade: verified_complete");
});

it("tracks the opposite check without adding calls when the first candidate was already correct", async () => {
  for (const policy of ["coding-v2", "coding-v2-focus"]) {
    const runFirst = await run(policy, "normal", 0);
    expect(runFirst).toMatchObject({ calls: 5, reads: [targets[0]], edits: 1,
      checks: [true], approvals: ["edit", "exec"], result: { exitCode: 0 } });
    expect(runFirst.marker !== undefined).toBe(policy === "coding-v2-focus");
  }
});

it("does not treat the suggestion as verification or approval", async () => {
  const denied = await run("coding-v2-focus", "deny");
  expect(denied.approvals).toContain("exec");
  expect(denied.checks).not.toContain(true);
  expect(denied.result.exitCode).toBe(1);
  expect(denied.result.lines).not.toContain("grade: verified_complete");
});

it("does not correct a model that ignores the index until the actual check fails", async () => {
  const ignored = await run("coding-v2-focus", "ignore");
  expect(ignored).toMatchObject({ calls: 9, marker: expect.any(Number), reads: targets, edits: 2,
    checks: [false, true], result: { exitCode: 0 } });
});
