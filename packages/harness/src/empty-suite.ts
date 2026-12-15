import type { ToolDefinition, ToolResult } from "@ar/contracts";
import type { ExecInput, ExecOutput } from "@ar/tools";

export const COVERAGE_POLICY = "coding-v2-coverage";
export const COVERAGE_GUIDANCE = "exec.testObservation summarizes untrusted Node stdout. Zero or all-skipped tests do not verify behavior even on exit 0. Check coverage with authorized evidence or report the gap. Absence means unknown.";

// Recognize literal shell strings or equivalent argv, not other launchers,
// package scripts, filters, environments or compound commands.
function reporter(input: ExecInput) {
  if (input.cwd !== undefined || input.env !== undefined || input.command.length > 64 || (input.args?.length ?? 0) > 2) return;
  const words = input.args === undefined ? input.command.split(" ") : [input.command, ...input.args];
  if (words[0] !== "node" || words[1] !== "--test") return;
  if (words.length === 2) return "default";
  if (words.length !== 3) return;
  if (words[2] === "--test-reporter=tap") return "tap";
  if (words[2] === "--test-reporter=spec") return "spec";
}

// The TAP reporter includes a diagnostic block per skipped test. Accept
// either tested form, with or without the optional type field.
function skippedTap(lines: string[], tests: number) {
  if (lines.pop() !== `1..${tests}`) return false;
  let i = 1; // TAP version 13
  for (let number = 1; number <= tests; number++) {
    const label = lines[i++];
    const prefix = "# Subtest: ";
    if (!label?.startsWith(prefix)) return false;
    const start = `ok ${number} - ${label.slice(prefix.length)} # SKIP`;
    const result = lines[i++];
    if (result !== start && !result?.startsWith(start + " ")) return false;
    if (lines[i++] !== "  ---" || !/^  duration_ms: \d+(?:\.\d+)?$/u.test(lines[i++] ?? "")) return false;
    if (lines[i] === "  type: 'test'") i++;
    if (lines[i++] !== "  ...") return false;
  }
  return i === lines.length;
}

// Only complete, plain Node summaries. No arbitrary stdout bytes go into
// the observation. Suites, todos, mixed results and unknown formats abstain.
function observation(input: ExecInput, output: ExecOutput) {
  const format = reporter(input);
  if (!format || output.exitCode !== 0 || output.truncated !== false || output.diagnostics
      || output.stderr !== "" || output.stdout.length > 16_384) return;
  const lines = output.stdout.split(/\r?\n/u);
  if (lines.pop() !== "" || lines.length < 8) return;
  const summary = lines.splice(-8);
  const tap = lines[0] === "TAP version 13";
  if (format !== "default" && format !== (tap ? "tap" : "spec")) return;
  const prefix = tap ? "# " : "ℹ ";
  const count = /^(?:#|ℹ) tests (0|[1-9]\d{0,3})$/u.exec(summary[0]!);
  if (!count) return;
  const tests = Number(count[1]);
  const fields = [`tests ${tests}`, "suites 0", "pass 0", "fail 0", "cancelled 0", `skipped ${tests}`, "todo 0"];
  if (fields.some((field, i) => summary[i] !== prefix + field)
      || !summary[7]!.startsWith(prefix) || !/^duration_ms \d+(?:\.\d+)?$/u.test(summary[7]!.slice(prefix.length))) return;
  if (tap) {
    if (!skippedTap(lines, tests)) return;
  } else if (lines.length !== tests || lines.some(line => !/^﹣ .+ # SKIP(?: |$)/u.test(line))) return;
  return { source: "node-test-stdout", tests, passed: 0, skipped: tests };
}

/** Enrich only the untrusted native receipt. Do not change success, stream
 * bytes, tool metadata, the verifier or how often a command is requested. */
export function withEmptySuiteObservation(tool: ToolDefinition): ToolDefinition {
  if (tool.name !== "exec") return tool;
  return {
    ...tool,
    async execute(raw, context) {
      const result = await tool.execute(raw, context) as ToolResult<ExecOutput>;
      if (result.status !== "success" || !result.output) return result;
      const testObservation = observation(raw as ExecInput, result.output);
      return testObservation ? { ...result, output: { ...result.output, testObservation } } : result;
    },
  };
}
