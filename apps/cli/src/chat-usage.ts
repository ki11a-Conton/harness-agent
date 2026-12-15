import type { Session } from "@ar/contracts";
import { latestReceipt, type ReceiptDeps } from "./chat-receipt.js";

type Counters = ReadonlyArray<number | undefined>;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function measured(value: unknown): Counters {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const usage = value as Record<string, unknown>;
  if (usage.source !== "measured") return [];
  const input = count(usage.inputTokens) ? usage.inputTokens : undefined;
  const output = count(usage.outputTokens) ? usage.outputTokens : undefined;
  const read = count(usage.cacheReadTokens) ? usage.cacheReadTokens : undefined;
  const written = count(usage.cacheCreationTokens) ? usage.cacheCreationTokens : undefined;
  // Prompt caching is a subset, never a second input charge. Only report
  // compatible subsets with a measured input count from the same call.
  if (input === undefined || usage.cacheUsageIssue !== undefined || (read ?? 0) + (written ?? 0) > input) return [input, output];
  return [input, output, read, written];
}

/** Project the latest settled turn's durable usage; never call a provider. */
export async function chatUsage(session: Session, deps: ReceiptDeps): Promise<string[]> {
  const receipt = await latestReceipt(session.id, deps);
  if (!receipt) return ["usage: no settled turn in this session"];
  const { turn, events } = receipt;
  const calls = new Map<string, { completion?: Counters; conflict?: boolean }>();
  let unlinked = 0;
  for (const event of events) {
    if (event.type !== "model.started" && event.type !== "model.completed" && event.type !== "model.failed") continue;
    const callId = event.payload.callId;
    if (typeof callId !== "string" || callId.length === 0) {
      if (event.type !== "model.failed") unlinked++;
      continue;
    }
    const call = calls.get(callId) ?? {};
    calls.set(callId, call);
    if (event.type !== "model.completed") continue;
    const usage = measured(event.payload.usage);
    if (call.completion !== undefined && JSON.stringify(call.completion) !== JSON.stringify(usage)) call.conflict = true;
    call.completion = usage;
  }
  const lines = [`usage: ${turn.id} (${turn.status})`, `journal model attempts: ${calls.size}`];
  if (unlinked) lines.push(`uncorrelated model start/completion records omitted: ${unlinked}`);
  const labels = ["input tokens (includes cache)", "output tokens", "cache read tokens (input subset)", "cache write tokens (input subset)"];
  for (const [i, label] of labels.entries()) {
    let included = 0, sum = 0n;
    for (const call of calls.values()) {
      const value = call.conflict ? undefined : call.completion?.[i];
      if (value !== undefined) { included++; sum += BigInt(value); }
    }
    lines.push(`${label}: ${included ? sum : "not reported"} (${included}/${calls.size} correlated attempts measured)`);
  }
  lines.push("Measured journal records only. Missing counts are not zero; not billing or account quota.");
  return lines;
}
