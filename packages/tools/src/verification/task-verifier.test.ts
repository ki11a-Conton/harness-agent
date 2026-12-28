import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TaskSpec, VerificationContext } from "@ar/contracts";
import { newSessionId } from "@ar/contracts";
import { TaskVerifier } from "./task-verifier.js";
import { ProcessExecutor } from "../process/executor.js";

let ws = "";

beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), "ar-vf-"));
  writeFileSync(join(ws, "out.txt"), "v1");
});

afterAll(() => rmSync(ws, { recursive: true, force: true }));

const NODE = process.execPath;

function context(over: Partial<VerificationContext> = {}): VerificationContext {
  return { sessionId: newSessionId(), cwd: ws, changedPaths: [], transcript: "", runStartedAt: Date.now(), ...over };
}

function task(specs: TaskSpec["verification"]): TaskSpec {
  return { id: "t1", goal: "g", ...(specs !== undefined ? { verification: specs } : {}) };
}

describe("TaskVerifier (VS-001)", () => {
  it("passes when a command exits 0", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(task([{ kind: "command", command: `${JSON.stringify(NODE)} -e "process.exit(0)"` }]), context());
    expect(r.passed).toBe(true);
    expect(r.checks[0]?.passed).toBe(true);
    expect(r.level).toBe(3);
    expect(r.checks[0]?.evidence?.type).toBe("test");
  });

  it("fails when a command exits non-zero", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(task([{ kind: "command", command: `${JSON.stringify(NODE)} -e "process.exit(1)"` }]), context());
    expect(r.passed).toBe(false);
    expect(r.checks[0]?.error?.code).toBe("VERIFICATION_FAILED");
    expect(r.level).toBe(1);
  });

  it("passes when an artifact exists", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(task([{ kind: "artifact", path: "out.txt" }]), context());
    expect(r.passed).toBe(true);
    expect(r.checks[0]?.evidence?.type).toBe("file");
  });

  it("fails when an artifact is missing", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(task([{ kind: "artifact", path: "missing.txt" }]), context());
    expect(r.passed).toBe(false);
    expect(r.checks[0]?.error).toBeDefined();
  });

  it("mustChange requires the path in changedPaths", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const ok = await v.verify(task([{ kind: "artifact", path: "out.txt", mustChange: true }]), context({ changedPaths: [join(ws, "out.txt")] }));
    expect(ok.passed).toBe(true);
    const bad = await v.verify(task([{ kind: "artifact", path: "out.txt", mustChange: true }]), context({ changedPaths: [] }));
    expect(bad.passed).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps case-distinct POSIX paths separate in change evidence", async () => {
    const result = await new TaskVerifier().verify(task([
      { kind: "artifact", path: "out.txt", mustChange: true },
      { kind: "diff", expectedPaths: ["out.txt"] },
      { kind: "diff", mustNotChange: ["out.txt"] },
    ]), context({ changedPaths: ["OUT.txt"] }));
    expect(result.checks.map(check => check.passed)).toEqual([false, false, true]);
    expect(result.checks[0]?.evidence?.description).toContain("unchanged");
  });

  it("requirement checks fail closed until a reviewer is wired", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(task([{ kind: "requirement", statement: "must be fast" }]), context());
    expect(r.passed).toBe(false);
    expect(r.checks[0]?.error?.code).toBe("VERIFICATION_FAILED");
  });

  it("level 0 and passed=false when no specs", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(task([]), context());
    expect(r.passed).toBe(false);
    expect(r.level).toBe(0);
  });

  it("mixed specs: one failure fails the run", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([
        { kind: "command", command: `${JSON.stringify(NODE)} -e "process.exit(0)"` },
        { kind: "artifact", path: "nope.txt" },
      ]),
      context(),
    );
    expect(r.passed).toBe(false);
    expect(r.checks).toHaveLength(2);
  });

  it("P1-14 diff: passes when the expected change set is exact", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([
        {
          kind: "diff",
          expectedPaths: ["src/a.ts", "src/b.ts"],
          mustNotChange: ["package.json"],
        },
      ]),
      context({ changedPaths: [join(ws, "src/a.ts"), join(ws, "src/b.ts")] }),
    );
    expect(r.passed).toBe(true);
    expect(r.checks[0]?.evidence?.type).toBe("diff");
  });

  it("P1-14 diff: reports missing expected changes as structured failure", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([{ kind: "diff", expectedPaths: ["src/a.ts", "src/b.ts"] }]),
      context({ changedPaths: [join(ws, "src/a.ts")] }),
    );
    expect(r.passed).toBe(false);
    const check = r.checks[0]!;
    expect(check.kind).toBe("diff");
    expect(check.evidence?.description).toContain("src/b.ts");
    expect(check.error?.code).toBe("VERIFICATION_FAILED");
  });

  it("P1-14 diff: unexpected destructive edits fail the gate", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([{ kind: "diff", mustNotChange: ["deploy.conf", "credentials.json"] }]),
      context({ changedPaths: [join(ws, "deploy.conf")] }),
    );
    expect(r.passed).toBe(false);
    const check = r.checks[0]!;
    expect(check.evidence?.description).toContain("deploy.conf");
    expect(check.evidence?.description).toContain("destructive");
  });

  it("requires a baseline to verify all original files survived", async () => {
    const verifier = new TaskVerifier();
    const spec = task([{ kind: "diff", forbidDeletions: true }]);
    const missing = await verifier.verify(spec, context());
    expect(missing.passed).toBe(false);
    expect(missing.checks[0]?.error?.message).toContain("baseline");
    expect((await verifier.verify(spec, context({ baselineFiles: [] }))).passed).toBe(true);
  });

  it("P1-16 diff: unexpected file deletion fails when a baseline file vanishes", async () => {
    const victim = join(ws, "victim.txt");
    writeFileSync(victim, "v1");
    rmSync(victim);
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([{ kind: "diff", forbidDeletions: true, description: "no deletions" }]),
      context({ baselineFiles: ["out.txt", "victim.txt"], changedPaths: [] }),
    );
    expect(r.passed).toBe(false);
    const check = r.checks[0]!;
    expect(check.evidence?.description).toContain("unexpected file deletion");
    expect(check.evidence?.description).toContain("victim.txt");
    expect(check.error?.code).toBe("VERIFICATION_FAILED");
  });

  it("P1-16 diff: generated-junk / format-explosion paths are forbidden by glob", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([{ kind: "diff", forbidPatterns: ["**/dist/**", "*.min.js"], description: "no junk" }]),
      context({ changedPaths: [join(ws, "src/a.ts"), join(ws, "dist/bundle.min.js")] }),
    );
    expect(r.passed).toBe(false);
    const check = r.checks[0]!;
    expect(check.evidence?.description).toContain("forbidden paths changed");
    expect(check.evidence?.description).toMatch(/bundle\.min\.js/);
  });

  it("P1-16 diff: maxFiles flags a large accidental rewrite", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([{ kind: "diff", maxFiles: 2, description: "small diff" }]),
      context({ changedPaths: [join(ws, "a.ts"), join(ws, "b.ts"), join(ws, "c.ts")] }),
    );
    expect(r.passed).toBe(false);
    const check = r.checks[0]!;
    expect(check.evidence?.description).toContain("too many files changed (3 > 2)");
    expect(check.error?.code).toBe("VERIFICATION_FAILED");
  });

  it("P1-16 diff: deletion/glob/maxFiles all satisfied passes", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(
      task([
        { kind: "diff", forbidDeletions: true, forbidPatterns: ["**/dist/**"], maxFiles: 5 },
      ]),
      context({ baselineFiles: ["out.txt"], changedPaths: [join(ws, "src/a.ts")] }),
    );
    expect(r.passed).toBe(true);
  });
});
describe("P8-2: incremental verification evidence", () => {
  it("emits step_started + step_completed with stable refs and outcome", async () => {
    const events: Array<{ phase: string; ref: string; passed?: boolean }> = [];
    const dir = await mkdtemp(join(tmpdir(), "task-verifier-step-"));
    await writeFile(join(dir, "out.txt"), "ok", "utf8");
    const v = new TaskVerifier({
      onStep: (event) => events.push(event),
      executor: {
        run: async () => ({ status: "success" as const, exitCode: 0, durationMs: 5, stdout: "", stderr: "" }),
      } as never,
    });
    const result = await v.verify(
      {
        id: "t",
        goal: "g",
        verification: [
          { kind: "command", command: "node test.js" },
          { kind: "artifact", path: "out.txt", mustChange: true },
        ],
      },
      { cwd: dir, changedPaths: ["out.txt"], sessionId: "s" as never, transcript: [] as never, runStartedAt: 1 },
    );
    await rm(dir, { recursive: true, force: true });
    expect(events).toHaveLength(4);
    // Steps may run in parallel — assert by content, not index.
    expect(events.filter((e) => e.phase === "started")).toHaveLength(2);
    const completed = events.filter((e) => e.phase === "completed");
    expect(completed).toHaveLength(2);
    expect(completed.every((e) => e.passed === true)).toBe(true);
    expect(events.some((e) => e.ref === "verification.step:command:node test.js")).toBe(true);
    expect(result.passed).toBe(true);
  });
});

/**
 * E4-R79 (F79-2): the structured-spec dispatch contract.
 *
 * `args` present  → executable + argv, spawned with `shell:false`.
 * `args` absent   → legacy full shell recipe, handed to the shell verbatim.
 *
 * These tests pin both halves. The argv half is what makes the Windows frozen
 * baseline scoreable: before the fix the args were shell-quoted POSIX-style and
 * re-parsed by cmd.exe, so a correct implementation failed.
 */
describe("E4-R79: TaskVerifier command spec dispatch", () => {
  /** Echo back the argv the verified process actually received. */
  const ECHO_ARGV = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";

  it("delivers argv byte-for-byte and never executes a metacharacter", async () => {
    const boundary = [
      "with space",
      "single'quote",
      'double"quote',
      "back\\slash",
      "paren(s)",
      "$DOLLAR",
      "amp&whoami",
      "semi;whoami",
      "pipe|whoami",
      "glob*star",
      "angle<gt>",
      "bang!",
      "空 格",
      "",
    ];
    const seen: string[] = [];
    const verifier = new TaskVerifier({
      executor: {
        // Record what the verifier asked for; prove it used the ARGV contract.
        runArgv: async (o: { file: string; args?: string[] }) => {
          seen.push(o.file, ...(o.args ?? []));
          return { status: "success" as const, exitCode: 0, durationMs: 1, stdout: "", stderr: "" };
        },
        run: async () => {
          throw new Error("structured spec must NOT go through the shell path");
        },
      } as never,
    });
    const r = await verifier.verify(task([{ kind: "command", command: NODE, args: ["-e", ECHO_ARGV, ...boundary] }]), context());
    expect(r.passed).toBe(true);
    expect(seen).toEqual([NODE, "-e", ECHO_ARGV, ...boundary]);
  });

  it("keeps the legacy command string on the shell path (no args field)", async () => {
    const calls: string[] = [];
    const verifier = new TaskVerifier({
      executor: {
        run: async (o: { command: string }) => {
          calls.push(o.command);
          return { status: "success" as const, exitCode: 0, durationMs: 1, stdout: "", stderr: "" };
        },
        runArgv: async () => {
          throw new Error("legacy recipe must NOT go through the argv path");
        },
      } as never,
    });
    const recipe = `${JSON.stringify(NODE)} -e "process.exit(0)" && echo done`;
    const r = await verifier.verify(task([{ kind: "command", command: recipe }]), context());
    expect(r.passed).toBe(true);
    // Passed through verbatim — never split or re-quoted.
    expect(calls).toEqual([recipe]);
  });

  it("treats an EMPTY args array as the argv contract, not as a shell recipe", async () => {
    // `args: []` is an explicit argv vector with zero arguments. It must not
    // silently degrade to shell interpretation of `command`.
    let argvUsed = false;
    const verifier = new TaskVerifier({
      executor: {
        runArgv: async () => {
          argvUsed = true;
          return { status: "success" as const, exitCode: 0, durationMs: 1, stdout: "", stderr: "" };
        },
        run: async () => {
          throw new Error("empty argv must NOT go through the shell path");
        },
      } as never,
    });
    const r = await verifier.verify(task([{ kind: "command", command: NODE, args: [] }]), context());
    expect(r.passed).toBe(true);
    expect(argvUsed).toBe(true);
  });

  it("reports the real nonzero exit code through the argv path", async () => {
    const v = new TaskVerifier({ executor: new ProcessExecutor() });
    const r = await v.verify(task([{ kind: "command", command: NODE, args: ["-e", "process.exit(5)"] }]), context());
    expect(r.passed).toBe(false);
    expect(r.checks[0]?.evidence?.description).toContain("exit code 5");
  });
});

describe("verification file identity and end state", () => {
  it("rejects directories in place of an artifact or a protected baseline file", async () => {
    mkdirSync(join(ws, "report.txt"));
    const result = await new TaskVerifier().verify(task([
      { kind: "artifact", path: "report.txt" },
      { kind: "diff", forbidDeletions: true },
      { kind: "diff", forbidDeletions: ["report.txt"] },
    ]), context({ baselineFiles: ["report.txt"] }));
    expect(result.checks.map(c => c.passed)).toEqual([false, false, false]);
    expect(result.checks[0]?.error?.message).toContain("regular file");
  });

  it("uses the same normalized paths for absolute, relative and repeated change evidence", async () => {
    const alias = ws + "/nested/../out.txt";
    const result = await new TaskVerifier().verify(task([
      { kind: "diff", expectedPaths: ["out.txt"], mustNotChange: ["other.txt"] },
      { kind: "diff", mustNotChange: ["out.txt"] },
      { kind: "artifact", path: "out.txt", mustChange: true },
    ]), context({ changedPaths: [alias] }));
    expect(result.checks.map(c => c.passed)).toEqual([true, false, true]);
    const repeated = await new TaskVerifier().verify(task([{ kind: "diff", maxFiles: 1 }]),
      context({ changedPaths: ["out.txt", "./out.txt", join(ws, "out.txt"), alias] }));
    expect(repeated.passed).toBe(true);
  });

  it("keeps command grouping and declared result order when checking final files", async () => {
    const calls: string[] = [];
    const result = await new TaskVerifier().verify(task([
      { kind: "artifact", path: "created.txt", mustChange: true },
      { kind: "command", command: "first" },
      { kind: "diff", forbidDeletions: ["created.txt"] },
      { kind: "command", command: "second" },
    ]), context({ changedPaths: ["created.txt"], executeCommand: async spec => {
      calls.push(spec.command);
      await Promise.resolve();
      if (spec.command === "first") {
        if (calls.length !== 2) throw new Error("lost command batching");
        writeFileSync(join(ws, "created.txt"), "done");
      }
      return { status: "success", output: { exitCode: 0, durationMs: 1 } };
    } }));
    expect(result.checks.map(c => c.kind)).toEqual(["artifact", "command", "diff", "command"]);
    expect(result.passed).toBe(true);
    expect(calls).toEqual(["first", "second"]);
  });

  it.each([1, null])("requires exit code zero from a standalone adapter even for success with exit %s", async exitCode => {
    const executor = { run: async () => ({ status: "success", exitCode, durationMs: 1 }) } as unknown as ProcessExecutor;
    const result = await new TaskVerifier({ executor }).verify(task([{ kind: "command", command: "check" }]), context());
    expect(result.passed).toBe(false);
    expect(result.checks[0]?.error?.code).toBe("VERIFICATION_FAILED");
  });
});

it("uses platform case rules for forbidden paths as well as exact paths", async () => {
  const result = await new TaskVerifier().verify(task([
    { kind: "diff", mustNotChange: ["dist/out.js"] },
    { kind: "diff", forbidPatterns: ["**/dist/**"] },
  ]), context({ changedPaths: ["DIST/out.js"] }));
  const allowed = process.platform !== "win32";
  expect(result.checks.map(c => c.passed)).toEqual([allowed, allowed]);
});

it("does not infer an agent edit from an artifact generated by a verifier", async () => {
  const result = await new TaskVerifier().verify(task([
    { kind: "artifact", path: "built.txt", mustChange: true },
    { kind: "command", command: "build" },
  ]), context({ executeCommand: async () => {
    await writeFile(join(ws, "built.txt"), "output");
    return { status: "success", output: { exitCode: 0, durationMs: 1 } };
  } }));
  expect(result.checks.map(c => c.passed)).toEqual([false, true]);
  expect(result.checks[0]?.error?.message).toContain("was not changed");
});

it("rejects a zero exit returned by a standalone adapter after cancellation", async () => {
  const controller = new AbortController();
  const executor = { run: async () => {
    controller.abort();
    return { status: "success", exitCode: 0, durationMs: 1 };
  } } as unknown as ProcessExecutor;
  const result = await new TaskVerifier({ executor }).verify(task([{ kind: "command", command: "check" }]),
    context({ signal: controller.signal }));
  expect(result.passed).toBe(false);
  expect(result.checks[0]?.error?.message).toContain("cancelled");
});

describe("verification cancellation at the observation boundary", () => {
  const artifact = task([{ kind: "artifact", path: "out.txt" }]);

  it("does not announce steps for a check cancelled before admission", async () => {
    const phases: string[] = [];
    const verifier = new TaskVerifier({ onStep: event => phases.push(event.phase) });
    await expect(verifier.verify(artifact, context({ signal: AbortSignal.abort() }))).rejects.toMatchObject({ name: "AbortError" });
    expect(phases).toEqual([]);
  });

  it("pairs a start listener's synchronous cancellation without launching a command", async () => {
    const controller = new AbortController(), phases: string[] = [];
    const verifier = new TaskVerifier({ onStep: event => {
      phases.push(event.phase + ":" + String(event.passed));
      if (event.phase === "started") controller.abort();
    } });
    let executions = 0;
    const pending = verifier.verify(task([{ kind: "command", command: "example" }]), context({
      signal: controller.signal, executeCommand: async () => { executions++; return { status: "success", output: { exitCode: 0, durationMs: 1 } }; },
    }));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(executions).toBe(0);
    expect(phases).toEqual(["started:undefined", "completed:false"]);
  });

  it("does not emit a passing file check after cancellation during the await", async () => {
    const controller = new AbortController(), completed: boolean[] = [];
    const verifier = new TaskVerifier({ onStep: event => {
      if (event.phase === "started") queueMicrotask(() => controller.abort());
      else completed.push(event.passed!);
    } });
    const result = await verifier.verify(artifact, context({ signal: controller.signal }));
    expect(result).toMatchObject({ passed: false, level: 1, checks: [{ passed: false, error: { message: "verification cancelled" } }] });
    expect(completed).toEqual([false]);
  });

  it("cannot promote an interrupted aggregate after its last completed event", async () => {
    const controller = new AbortController();
    const verifier = new TaskVerifier({ onStep: event => {
      if (event.phase === "completed") queueMicrotask(() => controller.abort());
    } });
    await expect(verifier.verify(artifact, context({ signal: controller.signal }))).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reports a cancelled host command even if the adapter returns exit zero", async () => {
    const controller = new AbortController();
    const result = await new TaskVerifier().verify(task([{ kind: "command", command: "example" }]), context({
      signal: controller.signal,
      executeCommand: async () => {
        controller.abort();
        return { status: "success", output: { exitCode: 0, durationMs: 1 } };
      },
    }));
    expect(result.passed).toBe(false);
    expect(result.checks[0]?.error?.message).toBe("verification cancelled");
  });
});
