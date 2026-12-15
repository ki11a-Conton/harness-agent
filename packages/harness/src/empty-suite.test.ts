import type { ToolExecutionContext, ToolResult } from "@ar/contracts";
import { DEFAULT_TOKEN_ESTIMATOR } from "@ar/context";
import { execTool, type ExecInput, type ExecOutput } from "@ar/tools";
import { expect, it, vi } from "vitest";
import { createCodingPromptPolicy, resolveAgentPromptPolicy } from "./coding-prompt-policy.js";
import { DEFAULT_CONTEXT_BUDGET } from "./config.js";
import { COVERAGE_GUIDANCE, COVERAGE_POLICY, withEmptySuiteObservation } from "./empty-suite.js";

const spec = "ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 27.51\n";
const tap = "TAP version 13\n1..0\n" + spec.replaceAll("ℹ", "#");
const skipped = tap.replace("1..0", "# Subtest: pending\nok 1 - pending # SKIP\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1")
  .replace("tests 0", "tests 1").replace("skipped 0", "skipped 1");
const shell = { command: "node --test" };
const direct = { command: "node", args: ["--test", "--test-reporter=tap"] };
const output: ExecOutput = { stdout: tap, stderr: "", exitCode: 0, truncated: false, durationMs: 35 };

async function inspect(input: ExecInput, result: ToolResult<ExecOutput>) {
  const execute = vi.fn(async () => result);
  const tool = withEmptySuiteObservation({ ...execTool, execute });
  const context = {} as ToolExecutionContext;
  const receipt = await tool.execute(input, context);
  expect(execute).toHaveBeenCalledExactlyOnceWith(input, context);
  expect(tool.metadata).toBe(execTool.metadata);
  return receipt;
}

it("uses the existing selector, freezes only primary guidance and fits the system reserve", () => {
  const policy = createCodingPromptPolicy(COVERAGE_POLICY);
  const base = createCodingPromptPolicy("coding-v2");
  expect(resolveAgentPromptPolicy(COVERAGE_POLICY)).toEqual(policy);
  expect(() => resolveAgentPromptPolicy("unknown")).toThrow(COVERAGE_POLICY);
  expect(policy).toEqual({ ...base, version: COVERAGE_POLICY, primary: base.primary + "\n\n" + COVERAGE_GUIDANCE });
  expect(Object.isFrozen(policy)).toBe(true);
  expect(DEFAULT_TOKEN_ESTIMATOR.estimate(policy.primary)).toBeLessThanOrEqual(DEFAULT_CONTEXT_BUDGET.reserved.system);
});

it("exposes only typed counts and provenance without changing streams, success or permissions", async () => {
  for (const [input, stdout, tests] of [
    [shell, spec, 0], [direct, tap.replaceAll("\n", "\r\n"), 0], [shell, skipped, 1],
    [direct, skipped.replace("  type: 'test'\n", ""), 1],
    [{ command: "node --test --test-reporter=spec" },
      "﹣ pending (1ms) # SKIP\n" + spec.replace("tests 0", "tests 1").replace("skipped 0", "skipped 1"), 1],
  ] as [ExecInput, string, number][]) {
    const result = { status: "success" as const, output: { ...output, stdout } };
    const testObservation = { source: "node-test-stdout", tests, passed: 0, skipped: tests };
    expect(await inspect(input, result)).toEqual({ ...result, output: { ...result.output, testObservation } });
    expect(result.output).not.toHaveProperty("testObservation");
  }
});

it("ignores other tools, contexts, shell syntax, flags, denials and ambiguous results", async () => {
  const other = { ...execTool, name: "other" };
  expect(withEmptySuiteObservation(other)).toBe(other);
  const good = { status: "success" as const, output };
  for (const input of [
    { command: "node --test && npm test" }, { command: "npm test" }, { command: "node --test test/a.cjs" },
    { command: "node", args: ["--test --test-reporter=tap"] }, { ...shell, args: [] }, { ...shell, cwd: "." },
    { ...direct, env: {} }, { command: "node --test --test-reporter=spec" },
  ]) expect(await inspect(input, good)).toBe(good);
  for (const status of ["failed", "denied", "timeout", "cancelled"] as const) {
    const result = { status, output };
    expect(await inspect(shell, result)).toBe(result);
  }
  for (const patch of [
    { exitCode: null }, { exitCode: 1 }, { truncated: true }, { stderr: "warning" }, { diagnostics: { incomplete: true as const } },
    ...[tap.slice(0, -1), tap + tap, "prefix\n" + tap, spec + "trailer\n", tap.replace("1..0", "1..2"),
      spec.replace("ℹ tests", "tests"), spec.replace("pass 0", "pass 1"), tap.replace("todo 0", "todo 1"),
      skipped.replace("# SKIP", "# TODO"), skipped.replace("ok 1", "not ok 1"), skipped.replace("skipped 1", "skipped 0"),
      skipped.replace("ok 1", "# extra\nok 1"), skipped.replaceAll("pending", "A".repeat(8192)),
    ].map(stdout => ({ stdout })),
  ]) {
    const result = { ...good, output: { ...output, ...patch } };
    expect(await inspect(shell, result)).toBe(result);
  }
});
