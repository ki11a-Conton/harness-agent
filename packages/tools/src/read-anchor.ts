import type { FileHandle } from "node:fs/promises";
import { fileSha256 } from "./file-coordination.js";
import type { LineRange } from "./read-ranges.js";
import { readSourceLines } from "./read-source.js";
import { DEFAULT_READ_BYTES } from "./read-window.js";

export const MAX_READ_ANCHOR = 4096;
const MAX_CANDIDATES = 8;
const MAX_CANDIDATE_BYTES = 8192;

export function validReadAnchor(text: string): boolean {
  return text.length <= MAX_READ_ANCHOR && !!text.trim() && !/[\0\uD800-\uDFFF]/u.test(text)
    && text.split("\n").length - Number(text.endsWith("\n")) <= 32;
}

export interface AnchorExcerpt {
  sha256: string;
  bytes: number;
  anchorStartLine: number;
  anchorEndLine: number;
  startLine: number;
  endLine: number;
  content: string;
}

// Return ambiguity to the caller for the same scope and file-identity
// checks as a successful read. It is never a successful tool result.
export interface AmbiguousAnchor {
  ambiguous: true;
  ranges?: LineRange[];
}

/** Find one whole-line block in the authorized file, not an edit target.
 * The hash and excerpt must come from the very same raw bytes. */
export async function readAnchorFromHandle(handle: FileHandle, expectedBytes: number, signal: AbortSignal,
  anchor: string, maxBytes = DEFAULT_READ_BYTES): Promise<AnchorExcerpt | AmbiguousAnchor> {
  const { bytes, raw, line, finalLf, excerpt } = await readSourceLines(handle, expectedBytes, signal, "anchor");
  const wanted = anchor.replace(/\r\n/g, "\n").split("\n");
  if (anchor.endsWith("\n")) wanted.pop();
  const eligible = raw.length - Number(anchor.endsWith("\n") && !finalLf);
  const hits: number[] = [];
  for (let i = 0; i + wanted.length <= eligible; i++) {
    const matches = wanted.every((value, j) => {
      const actual = line(i + j);
      return i + j === 0 && !value.startsWith("\ufeff") ? actual.replace(/^\ufeff/, "") === value : actual === value;
    });
    if (!matches) continue;
    if (hits.length === MAX_CANDIDATES) return { ambiguous: true };
    hits.push(i);
  }
  const hit = hits[0];
  if (hit === undefined) throw new Error("Exact whole-line anchor not found. Check indentation or use grep_search with a shorter literal.");

  if (hits.length > 1) {
    // Match windows include one neighbor per side. Merge only overlapping
    // context; never propose a partial list or overlapping anchors.
    const ranges: LineRange[] = [];
    let previousEnd = 0;
    for (const start of hits) {
      if (start < previousEnd) return { ambiguous: true };
      previousEnd = start + wanted.length;
      const startLine = Math.max(1, start);
      const endLine = Math.min(raw.length, previousEnd + 1);
      const prior = ranges.at(-1);
      if (prior && startLine <= prior.endLine) prior.endLine = endLine;
      else ranges.push({ startLine, endLine });
    }
    let remaining = Math.min(maxBytes, MAX_CANDIDATE_BYTES);
    for (const range of ranges) {
      remaining -= Buffer.byteLength(excerpt(range.startLine - 1, range.endLine));
      if (remaining < 0) return { ambiguous: true };
    }
    return { ambiguous: true, ranges };
  }
  let start = hit, end = hit + wanted.length;
  if (Buffer.byteLength(excerpt(start, end)) > maxBytes) throw new Error("Anchor exceeds maxBytes; increase the budget.");
  // Include at most one neighbor on each side for checking the intended site.
  if (start > 0 && Buffer.byteLength(excerpt(start - 1, end)) <= maxBytes) start--;
  if (end < raw.length && Buffer.byteLength(excerpt(start, end + 1)) <= maxBytes) end++;
  return { sha256: fileSha256(bytes), bytes: expectedBytes, anchorStartLine: hit + 1, anchorEndLine: hit + wanted.length,
    startLine: start + 1, endLine: end, content: excerpt(start, end) };
}

/** A single, versioned preflight for disjoint exact edit blocks. The range
 * positions are in request order; excerpts are in source order. No partial
 * receipt can imply that a missing/ambiguous later anchor was established. */
export interface AnchorBatchExcerpt {
  sha256: string;
  bytes: number;
  anchors: LineRange[];
  ranges: Array<LineRange & { content: string }>;
}

export function validReadAnchors(anchors: unknown): anchors is string[] {
  return Array.isArray(anchors) && anchors.length >= 2 && anchors.length <= 8
    && anchors.every(a => typeof a === "string" && validReadAnchor(a))
    && new Set(anchors.map(a => a.replace(/\r\n/g, "\n").replace(/\n$/, ""))).size === anchors.length;
}

export async function readAnchorsFromHandle(handle: FileHandle, expectedBytes: number, signal: AbortSignal,
  anchors: readonly string[], maxBytes = DEFAULT_READ_BYTES): Promise<AnchorBatchExcerpt> {
  const { bytes, raw, line, finalLf, excerpt } = await readSourceLines(handle, expectedBytes, signal, "anchor");
  const matches: LineRange[] = [];
  for (const anchor of anchors) {
    const wanted = anchor.replace(/\r\n/g, "\n").split("\n");
    if (anchor.endsWith("\n")) wanted.pop();
    const eligible = raw.length - Number(anchor.endsWith("\n") && !finalLf);
    let hit: number | undefined;
    for (let i = 0; i + wanted.length <= eligible; i++) {
      signal.throwIfAborted();
      if (!wanted.every((value, j) => {
        const actual = line(i + j);
        return i + j === 0 && !value.startsWith("\ufeff") ? actual.replace(/^\ufeff/, "") === value : actual === value;
      })) continue;
      if (hit !== undefined) throw new Error("Anchor batch is ambiguous at index " + matches.length + "; inspect that anchor individually.");
      hit = i;
    }
    if (hit === undefined) throw new Error("Anchor batch not found at index " + matches.length + "; inspect that anchor individually.");
    const range = { startLine: hit + 1, endLine: hit + wanted.length };
    if (matches.some(other => range.startLine <= other.endLine && other.startLine <= range.endLine))
      throw new Error("Anchor batch requires disjoint matches; overlapping anchors cannot be edited together.");
    matches.push(range);
  }
  const ranges = [...matches].sort((a, b) => a.startLine - b.startLine).map(range => ({
    ...range, content: excerpt(range.startLine - 1, range.endLine),
  }));
  if (ranges.reduce((sum, range) => sum + Buffer.byteLength(range.content), 0) > maxBytes)
    throw new Error("Anchor batch exceeds maxBytes; narrow anchors or increase the budget.");
  signal.throwIfAborted();
  return { sha256: fileSha256(bytes), bytes: expectedBytes, anchors: matches, ranges };
}
