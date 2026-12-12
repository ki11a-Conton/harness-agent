import { DEFAULT_READ_BYTES } from "./read-window.js";

export interface EditReadWindow { offset: number; limit: number; changedLine?: true }
interface EditLocation { window: EditReadWindow; bytes: number }

export const MAX_RECOVERY_ANCHOR = 4096;

// Only normalize horizontal ASCII whitespace for diagnostics. Keep punctuation,
// internal spaces and literal CR intact. Scan in linear time on long lines.
function trimEdges(line: string): string {
  let start = 0, end = line.length;
  while (line[start] === " " || line[start] === "\t") start++;
  while (end > start && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return line.slice(start, end);
}

/** The first and last lines must match. A shared prefix and suffix must
 * account for everything except one internal insertion, deletion or change.
 * Two distinct informative lines prevent braces alone from locating a block. */
function nearby(lines: string[], start: number, size: number, wanted: string[]): boolean {
  const n = wanted.length, shorter = Math.min(size, n);
  if (shorter < 2 || !wanted[0] || !wanted[n - 1] || lines[start + size - 1] !== wanted[n - 1]) return false;
  let prefix = 1, suffix = 1;
  while (prefix < shorter - 1 && lines[start + prefix] === wanted[prefix]) prefix++;
  while (suffix < shorter - prefix && lines[start + size - 1 - suffix] === wanted[n - 1 - suffix]) suffix++;
  if (Math.max(size, n) - prefix - suffix !== 1) return false;
  // Blank-line drift alone is too weak a signal for a recovery suggestion.
  if ((n >= size && !wanted[prefix]) || (size >= n && !lines[start + prefix])) return false;
  let first: string | undefined;
  for (let i = 0; i < n; i++) {
    if (i >= prefix && i < n - suffix) continue;
    const line = wanted[i]!;
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    if (first !== undefined && first !== line) return true;
    first = line;
  }
  return false;
}

/** Diagnostic only. Build a bounded view once on the first miss, never on
 * the exact edit path. Incomplete scans cannot establish uniqueness. */
export function createEditLocator(text: string) {
  const lines = text.length <= 256 * 1024 ? text.split("\n", 8193) : [];
  if (lines.length > 8192) return () => undefined;
  const endsWithNewline = text.endsWith("\n");
  if (endsWithNewline) lines.pop();
  const keys = lines.map(trimEdges);

  return (anchor: string, anchoredAtStart: boolean, startLine?: number): EditLocation | undefined => {
    if (!lines.length || !anchor || anchor.length > MAX_RECOVERY_ANCHOR) return;
    const requiresNewline = anchor.endsWith("\n");
    const wanted = (requiresNewline ? anchor.slice(0, -1) : anchor).split("\n").map(trimEdges);
    if (wanted.length > 32 || !wanted.some(Boolean)) return;
    const eligible = lines.length - (requiresNewline && !endsWithNewline ? 1 : 0);
    const from = (startLine ?? 1) - 1;
    const stop = anchoredAtStart ? 1 : startLine === undefined ? eligible : from + 1;
    const n = wanted.length;
    let full: number | undefined;
    let candidate: { start: number; size: number } | undefined;
    let ambiguous = false;
    for (let i = from; i < stop && i < eligible; i++) {
      if (keys[i] !== wanted[0]) continue;
      if (i + n <= eligible && wanted.every((line, j) => keys[i + j] === line)) {
        if (full !== undefined) return;
        full = i;
        continue;
      }
      if (full !== undefined || ambiguous) continue;
      for (let size = n - 1; size <= n + 1 && i + size <= eligible; size++) {
        if (!nearby(keys, i, size, wanted)) continue;
        if (candidate) { ambiguous = true; break; }
        candidate = { start: i, size };
      }
    }
    // A match of all normalized lines takes precedence over a changed block.
    if (full !== undefined) candidate = { start: full, size: n };
    else if (ambiguous || !candidate) return;
    const { start, size } = candidate;
    // Include room for the BOM and CRs removed from the original CRLF bytes.
    const bytes = Buffer.byteLength(lines.slice(start, start + size).join("\n")) + 3 + size;
    if (bytes > DEFAULT_READ_BYTES) return;
    const window: EditReadWindow = { offset: start + 1, limit: size };
    if (full === undefined) window.changedLine = true;
    return { window, bytes };
  };
}
