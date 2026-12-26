import { isAbsolute, relative, resolve, sep } from "node:path";
import { detectPromptInjection, detectSecrets } from "@ar/security";
import type { ExecInput } from "../tools/exec.js";
import type { ExecOutcome } from "./executor.js";

type FailureLocation = { path: string; line: number; column: number };
export interface NodeTestFailures {
  source: "node-test-tap-stdout";
  locations: FailureLocation[];
}
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_LOCATIONS = 4;
const MAX_OBSERVATION_BYTES = 768;
const MAX_TESTS = 2048;

function location(line: string, cwd: string): FailureLocation | undefined {
  const match = /^  location: '([^'\r\n]+):([1-9]\d{0,6}):([1-9]\d{0,6})'$/u.exec(line);
  if (!match || !isAbsolute(match[1]!) || match[1]!.length > 1024) return;
  const raw = match[1]!;
  // Lexical path only. Never open, resolve symlinks or authorize the reported
  // file. Restrict output to ordinary, local test filenames; the agent must
  // separately establish/authorize any subsequent access.
  if (raw.split(/[\\/]/u).some(part => part === ".." || part === ".")) return;
  const path = relative(resolve(cwd), raw).split(sep).join("/");
  const pieces = path.split("/");
  if (path.length > 256 || pieces.length > 12 || pieces.some(part =>
    !/^[A-Za-z0-9_][A-Za-z0-9_. -]*$/u.test(part) || part.includes("..") || part.toLowerCase() === "node_modules")
    || !/\.(?:test|spec)\.[cm]?[jt]s$/u.test(path)) return;
  return { path, line: Number(match[2]), column: Number(match[3]) };
}

function count(line: string, prefix: string): number | undefined {
  if (!line.startsWith(prefix)) return;
  const value = line.slice(prefix.length);
  return /^(?:0|[1-9]\d{0,3})$/u.test(value) ? Number(value) : undefined;
}

/** Deliberately narrow recognizer for complete, flat, native Node TAP test
 * receipts. Do not interpret arbitrary YAML, nested subtests, bailouts, mixed
 * stdout, or incomplete diagnostics. A syntactically valid stdout receipt is
 * still untrusted process data, never verification or authorization. */
function flatFailures(stdout: string, cwd: string): NodeTestFailures | undefined {
  const lines = stdout.split(/\r?\n/u);
  if (lines.some(line => line.length > 4096 || /[\r\0]/u.test(line))) return;
  if (lines.pop() !== "" || lines.shift() !== "TAP version 13" || lines.length < 9) return;
  const tail = lines.splice(-9);
  const tests = count(tail[0]!, "1..");
  const passed = count(tail[3]!, "# pass ");
  const failed = count(tail[4]!, "# fail ");
  if (tests === undefined || tests < 1 || tests > MAX_TESTS || passed === undefined
      || failed === undefined || failed < 1 || failed > MAX_LOCATIONS || passed + failed !== tests
      || tail[1] !== `# tests ${tests}` || tail[2] !== "# suites 0"
      || tail[5] !== "# cancelled 0" || tail[6] !== "# skipped 0" || tail[7] !== "# todo 0"
      || !/^# duration_ms \d+(?:\.\d+)?$/u.test(tail[8]!)) return;
  const locations: FailureLocation[] = [];
  let i = 0;
  for (let number = 1; number <= tests; number++) {
    const label = lines[i++];
    if (!label?.startsWith("# Subtest: ") || label.length > 512) return;
    const name = label.slice("# Subtest: ".length);
    const result = lines[i++];
    const error = result === `not ok ${number} - ${name}`;
    if (!name || (!error && result !== `ok ${number} - ${name}`) || lines[i++] !== "  ---"
        || !/^  duration_ms: \d+(?:\.\d+)?$/u.test(lines[i++] ?? "")) return;
    if (lines[i] === "  type: 'test'") i++;
    if (error) {
      const found = location(lines[i++] ?? "", cwd);
      if (!found || lines[i++] !== "  failureType: 'testCodeFailure'"
          || !lines[i]?.startsWith("  error: ")) return;
      // Remaining diagnostics may contain arbitrary assertion text and
      // stack traces, but must be in the same indented block. Copy none of it.
      while (i < lines.length && lines[i] !== "  ...") {
        if (!lines[i]?.startsWith("  ") || lines[i] === "  ---" || lines[i]?.startsWith("  location: ")) return;
        i++;
      }
      locations.push(found);
    }
    if (lines[i++] !== "  ...") return;
  }
  if (i !== lines.length || locations.length !== failed) return;
  const seen = new Set(locations.map(value => JSON.stringify(value)));
  if (seen.size !== locations.length) return;
  const observation: NodeTestFailures = { source: "node-test-tap-stdout", locations };
  if (Buffer.byteLength(JSON.stringify(observation)) <= MAX_OBSERVATION_BYTES) return observation;
}

/** Explicitly selected observation; never changes a process status or its
 * original streams. Avoid deriving hints from redacted/injection-bearing
 * logs (including credentials that cross diagnostic lines). */
export function nodeTestFailureLocations(input: ExecInput, cwd: string, output: ExecOutcome): NodeTestFailures | undefined {
  if (input.includeNodeTestFailures !== true || input.cwd !== undefined || input.env !== undefined
      || input.command !== "node" || input.args?.length !== 2 || input.args[0] !== "--test"
      || input.args[1] !== "--test-reporter=tap" || output.status !== "failed"
      || !Number.isSafeInteger(output.exitCode) || output.exitCode! <= 0 || output.cleanupFailed || output.truncated
      || output.stderr !== "" || Buffer.byteLength(output.stdout) > MAX_OUTPUT_BYTES) return;
  const observation = flatFailures(output.stdout, cwd);
  if (!observation || detectSecrets(output.stdout).hasSecret || detectPromptInjection(output.stdout).hasInjection) return;
  return observation;
}
