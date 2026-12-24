import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { DEFAULT_READ_BYTES, fileChunks } from "./read-window.js";

export interface LineRange { startLine: number; endLine: number }
export interface RangedRead {
  ranges: Array<LineRange & { content: string }>;
  sha256?: string;
  bytes?: number;
}

/** Source order lets every excerpt share a single forward scan. */
export function mergeOverlaps(input: readonly LineRange[]): LineRange[] {
  const ranges: LineRange[] = [];
  for (const next of [...input].sort((a, b) => a.startLine - b.startLine)) {
    const last = ranges.at(-1);
    if (last && next.startLine <= last.endLine) last.endLine = Math.max(last.endLine, next.endLine);
    else ranges.push({ ...next });
  }
  return ranges;
}

export async function readRangesFromHandle(handle: FileHandle, input: readonly LineRange[], options: {
  signal: AbortSignal; expectedBytes?: number; maxBytes?: number; versioned?: boolean;
}): Promise<RangedRead> {
  const requested = mergeOverlaps(input);
  const ranges: RangedRead["ranges"] = [];
  const digest = options.versioned ? createHash("sha256") : undefined;
  const maxBytes = options.maxBytes ?? DEFAULT_READ_BYTES;
  // An extra CR may belong to the last line's separator, including across reads.
  const scratch = Buffer.allocUnsafe(maxBytes + 1);
  let used = 0, available = maxBytes, totalBytes = 0;
  let line = 1, unterminated = false;

  const overBudget = () => new Error("Requested line ranges exceed maxBytes=" + maxBytes + ". Narrow the ranges or increase maxBytes.");
  function finishRange(range: LineRange, followedByLf: boolean): void {
    const end = followedByLf && used > 0 && scratch[used - 1] === 13 ? used - 1 : used;
    const content = scratch.toString("utf8", 0, end);
    const bytes = Buffer.byteLength(content);
    if (bytes > available) throw overBudget(); // Invalid UTF-8 can expand when decoded.
    ranges.push({ ...range, content });
    available -= bytes;
    used = 0;
  }

  for await (const chunk of fileChunks(handle, options.signal, options.expectedBytes)) {
    digest?.update(chunk);
    totalBytes += chunk.length;
    let pos = 0;
    while (pos < chunk.length && ranges.length < requested.length) {
      const range = requested[ranges.length]!;
      const newline = chunk.indexOf(10, pos);
      const end = newline < 0 ? chunk.length : newline;
      if (line >= range.startLine) {
        // Preserve separators inside a range. Omit the last line's separator.
        const stop = newline >= 0 && line < range.endLine ? end + 1 : end;
        if (used + stop - pos > available + 1) throw overBudget();
        used += chunk.copy(scratch, used, pos, stop);
      }
      unterminated = newline < 0;
      if (unterminated) break;
      if (line === range.endLine) finishRange(range, true);
      line++;
      pos = end + 1;
    }
    if (ranges.length === requested.length && !digest) return { ranges };
  }
  const last = requested[ranges.length];
  if (unterminated && last && line === last.endLine) finishRange(last, false);
  const missing = requested[ranges.length];
  if (missing) {
    throw new Error("Requested endLine " + missing.endLine + " is beyond end of file (" + (unterminated ? line : line - 1) + " lines).");
  }
  return digest ? { sha256: digest.digest("hex"), bytes: totalBytes, ranges } : { ranges };
}
