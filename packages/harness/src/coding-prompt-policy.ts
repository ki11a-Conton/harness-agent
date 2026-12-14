import { FOCUS_GUIDANCE, FOCUS_POLICY } from "./verification-focus.js";
import { buildCodingSystemPrompt, buildCodingV2SystemPrompt, CODING_PROMPT_VERSION, CODING_PROMPT_V2 } from "@ar/agents";
import { createProductionTools } from "@ar/tools";
import { PROGRESS_POLICY, PROGRESS_PREFIX, READ_CYCLE_FEEDBACK } from "./read-cycle-feedback.js";
import { PRODUCTION_TOOL_NAMES, READONLY_TOOL_NAMES } from "./tool-names.js";
import { HANDOFF_ADVICE, HANDOFF_POLICY, HANDOFF_PREFIX } from "./final-check-followthrough.js";

/** Persist actual compiled text, not just an identifier: the existing config
 * fingerprint then rejects silent same-version prompt changes on resume. */
export interface AgentPromptPolicy {
  readonly handoffAdvice?: typeof HANDOFF_ADVICE;
  readonly version: string;
  readonly primary: string;
  readonly readonlyWorker: string;
  readonly writeWorker: string;
  readonly readCycleFeedback?: typeof READ_CYCLE_FEEDBACK;
}

export type CodingPromptVersion = typeof CODING_PROMPT_VERSION | typeof CODING_PROMPT_V2 | typeof PROGRESS_POLICY;

export function createCodingPromptPolicy(version: CodingPromptVersion = "coding-v1"): AgentPromptPolicy {
  if (version === CODING_PROMPT_V2 || version === PROGRESS_POLICY) {
    const tools = createProductionTools({ networkMode: "deny", availableTools: () => [] });
    return Object.freeze({ version,
      ...(version === PROGRESS_POLICY ? { readCycleFeedback: READ_CYCLE_FEEDBACK } : {}),
      primary: (version === PROGRESS_POLICY ? PROGRESS_PREFIX : "") + buildCodingV2SystemPrompt({ role: "primary", tools }),
      readonlyWorker: buildCodingV2SystemPrompt({ role: "readonly-worker", tools: tools.filter(t => (READONLY_TOOL_NAMES as readonly string[]).includes(t.name)) }),
      writeWorker: buildCodingV2SystemPrompt({ role: "write-worker", tools }),
    });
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
  if (value === FOCUS_POLICY) {
    const base = createCodingPromptPolicy(CODING_PROMPT_V2);
    return Object.freeze({ ...base, version: FOCUS_POLICY, primary: base.primary + "\n\n" + FOCUS_GUIDANCE });
  }
  if (value === undefined || value === "legacy") return undefined;
  if (value === HANDOFF_POLICY) {
    const base = createCodingPromptPolicy(CODING_PROMPT_V2);
    return Object.freeze({ ...base, version: HANDOFF_POLICY, primary: HANDOFF_PREFIX + base.primary, handoffAdvice: HANDOFF_ADVICE });
  }
  if (value === CODING_PROMPT_VERSION) return createCodingPromptPolicy();
  if (value === CODING_PROMPT_V2 || value === PROGRESS_POLICY) return createCodingPromptPolicy(value);
  throw new TypeError(`Unsupported HARNESS_AGENT_PROMPT: use legacy, ${CODING_PROMPT_VERSION}, ${CODING_PROMPT_V2} or ${PROGRESS_POLICY}`);
}
