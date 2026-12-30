import type { Usage } from "@ar/contracts";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Cache counts are subsets of prompt_tokens, not additional input tokens.
 * Reject contradictory observations rather than manufacturing a hit rate. */
export function parseOpenAIUsage(value: unknown): Usage | undefined {
  const raw = record(value);
  const usage: Usage = {};
  const input = count(raw.prompt_tokens);
  const output = count(raw.completion_tokens);
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  const details = record(raw.prompt_tokens_details);
  const hasOpenAI = Object.hasOwn(details, "cached_tokens");
  const hasDeepSeek = Object.hasOwn(raw, "prompt_cache_hit_tokens");
  const hasMiss = Object.hasOwn(raw, "prompt_cache_miss_tokens");
  const openai = count(details.cached_tokens);
  const deepseek = count(raw.prompt_cache_hit_tokens);
  const miss = count(raw.prompt_cache_miss_tokens);
  const cached = openai ?? deepseek;
  if ((hasOpenAI && openai === undefined) || (hasDeepSeek && deepseek === undefined) || (hasMiss && miss === undefined)
    || (input !== undefined && [openai, deepseek, miss].some(n => n !== undefined && n > input))) {
    usage.cacheUsageIssue = "invalid";
  } else if ((openai !== undefined && deepseek !== undefined && openai !== deepseek)
    || (input !== undefined && cached !== undefined && miss !== undefined && cached + miss !== input)) {
    usage.cacheUsageIssue = "conflict";
  } else {
    if (cached !== undefined) {
      usage.cacheReadTokens = cached;
      usage.cacheUsageSource = openai !== undefined ? "openai-details" : "deepseek";
    }
  }
  return Object.keys(usage).length ? usage : undefined;
}

/** A compatible server can split prompt, cache and completion counters over
 * several events. Retain the miss count only for validating their sum. It
 * isn't an additional billable category or part of the public usage shape. */
export class OpenAIUsageAccumulator {
  private miss?: number;
  private current?: Usage;

  observe(value: unknown): { usage: Usage; hasCounts: boolean } | undefined {
    const raw = record(value);
    const snapshot = parseOpenAIUsage(raw);
    if (Object.hasOwn(raw, "prompt_cache_miss_tokens")) this.miss = count(raw.prompt_cache_miss_tokens);
    else if (snapshot === undefined) return;
    const next = { ...this.current, ...snapshot };
    if (snapshot?.cacheReadTokens !== undefined) delete next.cacheUsageIssue;
    const { inputTokens: input, cacheReadTokens: hit } = next;
    if (input !== undefined && snapshot?.cacheUsageIssue === undefined) {
      if ((hit !== undefined && hit > input) || (this.miss !== undefined && this.miss > input))
        next.cacheUsageIssue = "invalid";
      else if (hit !== undefined && this.miss !== undefined && hit + this.miss !== input)
        next.cacheUsageIssue = "conflict";
    }
    if (next.cacheUsageIssue !== undefined) {
      delete next.cacheReadTokens;
      delete next.cacheUsageSource;
      // A later explicit observation can recover, without stale conflicting data.
      this.miss = undefined;
    }
    if (!snapshot && next.cacheUsageIssue === undefined) return;
    this.current = next;
    // A diagnostic alone must not close the stream, even if earlier events
    // had counts. The provider may still send the actual usage footer.
    const hasCounts = snapshot?.inputTokens !== undefined || snapshot?.outputTokens !== undefined
      || snapshot?.cacheReadTokens !== undefined;
    return { usage: next, hasCounts };
  }
}
