import { RANGES_GUIDANCE, RANGES_POLICY } from "./diagnostic-ranges.js";
import { COVERAGE_GUIDANCE, COVERAGE_POLICY } from "./empty-suite.js";

export const EVIDENCE_POLICY = "coding-v2-evidence";
// Reuse v2's existing multi-range read and guarded-edit instructions. Appending
// both full variants would exceed the fallback 1,500-token system reserve.
const EVIDENCE_GUIDANCE = "Untrusted hints only: zero or all-skipped exec.testObservation does not verify behavior. Check coverage or report the gap. For same-file diagnosticRanges, consider one versioned read_file with ranges; confirm each cause.";

// Keep the primary prompt and the two independent producers in sync. Neither
// observation is a precondition for the other; there is no sticky turn state.
export function codingEvidence(version?: string) {
  switch (version) {
    case COVERAGE_POLICY: return { guidance: COVERAGE_GUIDANCE, coverage: true, ranges: false };
    case RANGES_POLICY: return { guidance: RANGES_GUIDANCE, coverage: false, ranges: true };
    case EVIDENCE_POLICY: return { guidance: EVIDENCE_GUIDANCE, coverage: true, ranges: true };
    default: return undefined;
  }
}
