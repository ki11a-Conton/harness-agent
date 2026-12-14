import type { VerificationSpec } from "@ar/contracts";

export const FOCUS_POLICY = "coding-v2-focus";
export const FOCUS_GUIDANCE = "When locating tests use search_files with includeSummary=true. If the current search returns summary.verificationTargetIndex, it is the zero-based index in hits of the exact path named by a configured check. Inspect the relevant assertions before editing. This is only a path match, not permission or a test result. Do not weaken checks.";

/** Match a deliberately small command language, not arbitrary shell. No
 * discovery, expansion or command execution. Ambiguity means no hint. */
export function singleTestTarget(specs?: readonly VerificationSpec[]): string | undefined {
  const check = specs?.[0];
  if (specs?.length !== 1 || check?.kind !== "command" || check.command.length > 300) return;
  if (check.args !== undefined && check.args.length > 3) return;
  const words = check.args === undefined ? check.command.split(" ") : [check.command, ...check.args];
  const raw = words.pop();
  if (!raw || raw.length > 256) return;
  const path = raw.replace(/^\.\//u, "");
  const parts = path.split("/");
  if (parts.length > 12 || parts.some(part => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(part)
    || part.includes("..") || part.toLowerCase() === "node_modules")) return;
  const file = parts.at(-1)!;
  if (words.length === 2 && words[0] === "node" && words[1] === "--test"
      && /\.(?:test|spec)\.[cm]?[jt]s$/u.test(file)) return path;
  const pytest = words.length === 1 && words[0] === "pytest"
    || words.length === 3 && (words[0] === "python" || words[0] === "python3") && words[1] === "-m" && words[2] === "pytest";
  if (pytest && /^(?:test_.*|.*_test)\.py$/u.test(file)) return path;
}
