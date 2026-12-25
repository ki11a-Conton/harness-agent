import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { ContextPipelineBuildOptions } from "@ar/context";

export const BATCH_READ_RECOVERY_POLICY = "coding-v2-batch-recovery";
export const BATCH_READ_RECOVERY_PREFIX = `[${BATCH_READ_RECOVERY_POLICY}] `;
export const BATCH_READ_RECOVERY_ADVICE = "Partial read batch: some independent reads returned complete snapshots but another path was missing. If the successful receipts remain visible and sufficient, reuse them and target only missing evidence. Honor explicit rereads, refresh stale versions, and respect all permission and sandbox boundaries.";

type History = NonNullable<ContextPipelineBuildOptions["messages"]>;
const maxReceiptChars = 16_384;
const maxSnapshotBytes = 8192;

function completeSnapshot(text: string, path: string): boolean {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).length !== 4 || value.path !== path || typeof value.content !== "string") return false;
    const bytes = Buffer.byteLength(value.content, "utf8");
    return bytes <= maxSnapshotBytes && value.bytes === bytes
      && createHash("sha256").update(value.content, "utf8").digest("hex") === value.sha256;
  } catch {
    return false;
  }
}

/** Advice only for a complete recent batch of independent, full native
 * reads. Match each response by call ID and require a bounded, exact snapshot
 * for successes. Only the native missing-file diagnostic qualifies as a
 * failure; denial, cancellation, partial output, mismatch and writes abstain. */
export function hasPartialReadBatch(cwd: string, messages: History = []): boolean {
  let n = 0;
  for (let i = messages.length - 1; i >= 0 && messages[i]?.role === "tool"; i--) {
    if (++n > 4) return false;
  }
  if (n < 2) return false;
  const request = messages.at(-n - 1);
  if (request?.role !== "assistant" || request.toolCalls?.length !== n) return false;

  const ids = new Map<string, string>(), paths = new Set<string>();
  for (const call of request.toolCalls) {
    if (!call.id || call.name !== "read_file" || ids.has(call.id)
        || !call.args || Object.keys(call.args).length !== 2 || !Object.hasOwn(call.args, "path") || !Object.hasOwn(call.args, "versioned")
        || call.args.versioned !== true || typeof call.args.path !== "string" || !call.args.path || call.args.path.length > 512) return false;
    const path = resolve(cwd, call.args.path);
    if (paths.has(path)) return false;
    paths.add(path);
    ids.set(call.id, path);
  }

  let successes = 0, missing = 0;
  for (const message of messages.slice(-n)) {
    const id = message.toolCallId;
    const path = id && ids.get(id);
    if (!id || !path || message.content.length > maxReceiptChars) return false;
    ids.delete(id);
    // Node's open error is used by read_file; no other failed status or
    // explanation is treated as a recoverable missing path.
    const absent = `[failed] ENOENT: no such file or directory, open '${path}'`;
    if (message.content === absent || message.content.startsWith(absent + "\nIf the parent directory exists, check the spelling with search_files ")) missing++;
    else if (completeSnapshot(message.content, path)) successes++;
    else return false;
  }
  return ids.size === 0 && successes > 0 && missing > 0;
}
