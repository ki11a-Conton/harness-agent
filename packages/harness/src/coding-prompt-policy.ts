import { RECEIPT_REVIEW_ADVICE, RECEIPT_REVIEW_POLICY, RECEIPT_REVIEW_PREFIX } from "./receipt-review.js";
import { RANGES_GUIDANCE, RANGES_POLICY } from "./diagnostic-ranges.js";
import { codingEvidence, EVIDENCE_POLICY } from "./coding-evidence.js";
import { FOCUS_GUIDANCE, FOCUS_POLICY } from "./verification-focus.js";
import { buildCodingSystemPrompt, buildCodingV2SystemPrompt, CODING_PROMPT_VERSION, CODING_PROMPT_V2 } from "@ar/agents";
import { createProductionTools } from "@ar/tools";
import { PROGRESS_POLICY, PROGRESS_PREFIX, READ_CYCLE_FEEDBACK } from "./read-cycle-feedback.js";
import { BATCH_READ_RECOVERY_ADVICE, BATCH_READ_RECOVERY_POLICY, BATCH_READ_RECOVERY_PREFIX } from "./batch-read-recovery.js";
import { PRODUCTION_TOOL_NAMES, READONLY_TOOL_NAMES } from "./tool-names.js";
import { COVERAGE_GUIDANCE, COVERAGE_POLICY } from "./empty-suite.js";
import { HANDOFF_ADVICE, HANDOFF_POLICY, HANDOFF_PREFIX, HANDOFF_CHAIN_POLICY, HANDOFF_CHAIN_PREFIX } from "./final-check-followthrough.js";

/** Persist actual compiled text, not just an identifier: the existing config
 * fingerprint then rejects silent same-version prompt changes on resume. */
export interface AgentPromptPolicy {
  readonly receiptReviewAdvice?: typeof RECEIPT_REVIEW_ADVICE;
  readonly handoffAdvice?: typeof HANDOFF_ADVICE;
  readonly version: string;
  readonly primary: string;
  readonly readonlyWorker: string;
  readonly writeWorker: string;
  readonly readCycleFeedback?: typeof READ_CYCLE_FEEDBACK;
  readonly batchReadRecoveryAdvice?: typeof BATCH_READ_RECOVERY_ADVICE;
}

const versions = [
  CODING_PROMPT_VERSION, CODING_PROMPT_V2, PROGRESS_POLICY, FOCUS_POLICY, HANDOFF_POLICY,
  HANDOFF_CHAIN_POLICY, RANGES_POLICY, COVERAGE_POLICY, EVIDENCE_POLICY, RECEIPT_REVIEW_POLICY,
  BATCH_READ_RECOVERY_POLICY,
] as const;
export type CodingPromptVersion = typeof versions[number];

export function createCodingPromptPolicy(version: CodingPromptVersion = "coding-v1"): AgentPromptPolicy {
  if (version === RECEIPT_REVIEW_POLICY) {
    const base = createCodingPromptPolicy(CODING_PROMPT_V2);
    return Object.freeze({ ...base, version, primary: RECEIPT_REVIEW_PREFIX + base.primary, receiptReviewAdvice: RECEIPT_REVIEW_ADVICE });
  }
  if (version === FOCUS_POLICY || version === HANDOFF_POLICY || version === HANDOFF_CHAIN_POLICY || version === RANGES_POLICY) {
    const base = createCodingPromptPolicy(CODING_PROMPT_V2);
    if (version === HANDOFF_POLICY || version === HANDOFF_CHAIN_POLICY) {
      const prefix = version === HANDOFF_CHAIN_POLICY ? HANDOFF_CHAIN_PREFIX : HANDOFF_PREFIX;
      return Object.freeze({ ...base, version, primary: prefix + base.primary, handoffAdvice: HANDOFF_ADVICE });
    }
    const guidance = version === FOCUS_POLICY ? FOCUS_GUIDANCE : RANGES_GUIDANCE;
    return Object.freeze({ ...base, version, primary: base.primary + "\n\n" + guidance });
  }
  if (version === CODING_PROMPT_V2 || version === PROGRESS_POLICY) {
    const tools = createProductionTools({ networkMode: "deny", availableTools: () => [] });
    return Object.freeze({ version,
      ...(version === PROGRESS_POLICY ? { readCycleFeedback: READ_CYCLE_FEEDBACK } : {}),
      primary: (version === PROGRESS_POLICY ? PROGRESS_PREFIX : "") + buildCodingV2SystemPrompt({ role: "primary", tools }),
      readonlyWorker: buildCodingV2SystemPrompt({ role: "readonly-worker", tools: tools.filter(t => (READONLY_TOOL_NAMES as readonly string[]).includes(t.name)) }),
      writeWorker: buildCodingV2SystemPrompt({ role: "write-worker", tools }),
    });
  }
  if (version === BATCH_READ_RECOVERY_POLICY) {
    const base = createCodingPromptPolicy(CODING_PROMPT_V2);
    return Object.freeze({ ...base, version, primary: BATCH_READ_RECOVERY_PREFIX + base.primary, batchReadRecoveryAdvice: BATCH_READ_RECOVERY_ADVICE });
  }
  if (version === COVERAGE_POLICY) {
    const base = createCodingPromptPolicy(CODING_PROMPT_V2);
    return Object.freeze({ ...base, version, primary: base.primary + "\n\n" + COVERAGE_GUIDANCE });
  }
  if (version === EVIDENCE_POLICY) {
    const base = createCodingPromptPolicy(CODING_PROMPT_V2);
    const guidance = codingEvidence(version)!.guidance;
    return Object.freeze({ ...base, version, primary: base.primary + "\n\n" + guidance });
  }
  if (version !== CODING_PROMPT_VERSION) throw new TypeError("unsupported coding prompt version");
  return Object.freeze({
    version: CODING_PROMPT_VERSION,
    primary: buildCodingSystemPrompt({ role: "primary", toolNames: PRODUCTION_TOOL_NAMES }),
    readonlyWorker: buildCodingSystemPrompt({ role: "readonly-worker", toolNames: READONLY_TOOL_NAMES }),
    writeWorker: buildCodingSystemPrompt({ role: "write-worker", toolNames: PRODUCTION_TOOL_NAMES }),
  });
}

/** Shared CLI/Web opt-in. Legacy is the unchanged baseline; quality promotion
 * requires a real paired evaluation, independently of engineering acceptance. */
export function resolveAgentPromptPolicy(value?: string): AgentPromptPolicy | undefined {
  if (value === undefined || value === "legacy") return undefined;
  const version = versions.find(candidate => candidate === value);
  if (version !== undefined) return createCodingPromptPolicy(version);
  throw new TypeError(`Unsupported HARNESS_AGENT_PROMPT: use legacy, ${versions.join(", ")}`);
}
