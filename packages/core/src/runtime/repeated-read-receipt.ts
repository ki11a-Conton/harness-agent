import type { Message, ToolCall, ToolResult, TurnId } from "@ar/contracts";

type ReadReceipt = { path: string; sha256: string; bytes: number; content: string; unchanged?: boolean };
const MAX_RECEIPT = 64 * 1024;
const MAX_HISTORY = 40;
function fullRead(value: unknown): value is ReadReceipt {
  if (value === null || typeof value !== "object") return false;
  const row = value as ReadReceipt;
  return typeof row.path === "string" && typeof row.sha256 === "string" && /^[a-f0-9]{64}$/u.test(row.sha256)
    && Number.isSafeInteger(row.bytes) && row.bytes >= 0 && typeof row.content === "string"
    && Object.keys(row).every(key => ["path", "sha256", "bytes", "content", "unchanged"].includes(key));
}
function fullReadCall(call: ToolCall): boolean {
  return call.name === "read_file" && call.args.versioned === true
    && Object.entries(call.args).every(([key, value]) => value === undefined || ["path", "versioned", "compareSha256"].includes(key));
}
export function repeatedReadCandidate(call: ToolCall, result: ToolResult, raw: string): ReadReceipt | undefined {
  if (!fullReadCall(call) || typeof call.args.compareSha256 !== "string" || result.status !== "success"
    || !fullRead(result.output) || result.output.unchanged !== true || result.output.sha256 !== call.args.compareSha256.toLowerCase()
    || Buffer.byteLength(raw) > MAX_RECEIPT) return;
  return result.output;
}
/** Consult only an exact complete, previously rendered tool receipt in the
 * same turn. Never use a model's proposed digest alone as proof of prior
 * evidence. Correlate each tool message with its nearest contiguous assistant
 * call batch, not a globally reused provider tool ID. */
export function repeatedReadView(current: ReadReceipt, messages: readonly Message[], turnId: TurnId): string | undefined {
  const tail = messages.slice(-MAX_HISTORY);
  for (let i = tail.length - 1; i >= 0; i--) {
    const msg = tail[i]!;
    if (msg.turnId !== turnId || msg.role !== "tool" || !msg.toolCallId || Buffer.byteLength(msg.content) > MAX_RECEIPT) continue;
    let owner = i - 1;
    while (owner >= 0 && tail[owner]!.role === "tool") owner--;
    const assistant = tail[owner];
    if (assistant?.role !== "assistant" || assistant.turnId !== turnId) continue;
    const calls = assistant.toolCalls?.filter(c => c.id === msg.toolCallId) ?? [];
    if (calls.length !== 1 || !fullReadCall(calls[0]!)) continue;
    try {
      const prior: unknown = JSON.parse(msg.content);
      if (!fullRead(prior) || prior.path !== current.path || prior.sha256 !== current.sha256
          || prior.bytes !== current.bytes || prior.content !== current.content) continue;
      return JSON.stringify({ path: current.path, sha256: current.sha256, bytes: current.bytes, unchanged: true });
    } catch { continue; /* unstructured or artifact preview; not prior evidence */ }
  }
}
