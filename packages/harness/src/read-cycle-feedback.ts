import { computeArgsHash } from "@ar/contracts";
import type { ContextPipelineBuildOptions } from "@ar/context";

export const PROGRESS_POLICY = "coding-v2-progress";
// The existing Runtime snapshot freezes the primary prompt even for an
// empty chat that has never passed the host's first loaded-session gate.
export const PROGRESS_PREFIX = `[${PROGRESS_POLICY}] `;

// This fixed advice is the entire contribution to the trusted prompt.
// Never splice in paths, queries, call IDs, tool output or model text.
export const READ_CYCLE_FEEDBACK = "Repeated inspection cycle: the same reads or searches returned the same visible results twice. Reuse that evidence. If sufficient, take the next authorized step and verify; otherwise target a specific missing fact or report the blocker.";

const inspections = new Set(["read_file", "search_files", "grep_search", "repo_tree", "symbol_search"]);
const minPeriod = 3, maxPeriod = 5;
type Trace = { action: string; result: string };

function same(a: Trace, b: Trace | undefined): boolean {
  return a.action === b?.action && a.result === b.result;
}

/** Advisory only. Look back at most two cycles plus one preceding decision.
 * Require separate decisions with adjacent, matching receipts. A batch, user
 * steer, system observation, write, poll or incomplete pair breaks the run. */
export function startsReadCycle(messages: ContextPipelineBuildOptions["messages"] = []): boolean {
  if (messages.length < 4 * minPeriod) return false;
  const latest: Trace[] = [];
  for (let i = messages.length - 1; i > 0 && latest.length < 2 * maxPeriod + 1; i -= 2) {
    const request = messages[i - 1]!, response = messages[i]!;
    if (request.role !== "assistant" || request.toolCalls?.length !== 1 || response.role !== "tool") break;
    const call = request.toolCalls[0]!;
    if (!call.id || response.toolCallId !== call.id || !inspections.has(call.name)) break;
    // Non-success, blocked and artifact-preview receipts begin with a
    // bracketed status. Skip ambiguous plain-text results conservatively.
    const result = response.content;
    if (!result || result.length > 32_768 || /^\[[a-z]/iu.test(result)) break;
    latest.push({ action: call.name + ":" + computeArgsHash(call.args), result });
  }

  // Runtime already owns identical and alternating stalls. Require every
  // action in the longer cycle to be distinct, and its next result unchanged.
  for (let period = minPeriod; period <= maxPeriod && 2 * period <= latest.length; period++) {
    const cycle = latest.slice(0, period);
    if (new Set(cycle.map(t => t.action)).size !== period) continue;
    if (!cycle.every((t, j) => same(t, latest[j + period]))) continue;
    // ABCABC qualifies; ABCABCA is the same ongoing loop, not a new alert.
    return !same(cycle[0]!, latest[2 * period]);
  }
  return false;
}
