import { DEFAULT_READ_BYTES } from "./read-window.js";

/**
 * P2-28 File Edit Primitive Improvements.
 *
 * The old edit_file always read + rewrote the whole file and replaced the FIRST
 * occurrence of an anchor silently — replaceAll avoided ambiguity, but there was
 * no way to (a) target a specific occurrence, (b) edit by LINE RANGE instead of
 * reproducing surrounding text, or (c) see WHAT changed (a recorded diff).
 *
 * This module provides pure, deterministic primitives:
 *   applyReplace       — text-anchor replace with `occurrence` / `replaceAll`
 *                        control, still defaulting to "first occurrence" for
 *                        backward compatibility.
 *   applyLineRange     — structured, range-based edit (1-based inclusive lines),
 *                        so the agent never has to reproduce the whole file for
 *                        a local change.
 *   lineDiff           — a lightweight before/after line diff for evidence.
 *
 * All are pure over strings → exhaustively unit-testable; the edit_file tool
 * consumes them.
 */

export interface ApplyReplaceOptions {
  /** Replace all occurrences (mutually exclusive with `occurrence`). */
  replaceAll?: boolean;
  /** Replace exactly the Nth (1-based) occurrence. */
  occurrence?: number;
  /** Refuse a second possible start, including an overlapping one, before rendering changes. */
  requireUnique?: boolean;
}

interface ReplacementSpan {
  start: number;
  end: number;
  insertedLength: number;
}

export interface ApplyResult {
  ok: boolean;
  content: string;
  /** Number of replacements actually made. */
  count: number;
  /** Non-overlapping matches for ordinary replacements. A uniqueness failure stops at the second candidate. */
  matched: number;
  /** Changed spans in original UTF-16 offsets, ordered by the batch preflight. */
  batchSpans?: ReplacementSpan[];
  ambiguous?: true;
  /** Diagnostic read window only; it never authorizes a replacement. */
  reread?: { offset: number; limit: number };
  error?: string;
}

/** Match CRLF and LF in one view while retaining original offsets.
 * No other Unicode or punctuation normalization is performed. */
function lfView(content: string): { text: string; nextOriginalOffset: (index: number) => number } {
  let nextCr = content.indexOf("\r\n");
  if (nextCr < 0) return { text: content, nextOriginalOffset: index => index };

  // Drop only the CR from each pair. Join bounded groups so a dense file
  // does not keep millions of substrings or replacement ropes alive.
  const chunks: string[] = [], spans: string[] = [];
  let start = 0;
  for (let cr = nextCr; cr >= 0; cr = content.indexOf("\r\n", cr + 2)) {
    spans.push(content.slice(start, cr));
    start = cr + 1;
    if (spans.length === 4096) {
      chunks.push(spans.join(""));
      spans.length = 0;
    }
  }
  spans.push(content.slice(start));
  chunks.push(spans.join(""));
  let removed = 0;
  return {
    text: chunks.join(""),
    // Both edit paths request disjoint spans in ascending order. At the LF
    // itself the original boundary precedes CR; just past LF it includes CR.
    nextOriginalOffset(index) {
      while (nextCr >= 0 && nextCr - removed < index) {
        removed++;
        nextCr = content.indexOf("\r\n", nextCr + 2);
      }
      return index + removed;
    },
  };
}

/** Locate the first two candidate starts for an actionable error. Offsets are
 * in the LF view without the BOM. Columns use 1-based UTF-16 code units, as
 * grep_search does. Only scan line boundaries when reporting a conflict. */
function duplicateAnchor(text: string, anchor: string, first: number, bomLength: number, lastStart = Infinity): string | undefined {
  const second = text.indexOf(anchor, first + 1);
  if (second < 0 || second > lastStart) return;
  let line = 1, lineStart = 0;
  let newline = text.indexOf("\n");
  function location(offset: number): string {
    while (newline >= 0 && newline < offset) {
      line++;
      lineStart = newline + 1;
      newline = text.indexOf("\n", lineStart);
    }
    const column = offset - lineStart + 1 + (line === 1 ? bomLength : 0);
    return `line ${line}, column ${column}`;
  }
  return `anchor is ambiguous at ${location(first)} and ${location(second)}; read the target lines and use a unique anchor`;
}

/** An exact miss may still identify a useful read window. Compare whole
 * lines, ignoring only leading ASCII spaces and tabs. A partial scan cannot
 * establish uniqueness, so over-budget inputs get the ordinary miss. */
function indentationReadWindow(text: string, anchor: string, anchoredAtStart: boolean): ApplyResult["reread"] {
  if (!anchor || anchor.length > 4096 || text.length > 256 * 1024) return;
  const requiresNewline = anchor.endsWith("\n");
  const withoutIndent = (line: string) => line.replace(/^[ \t]+/, "");
  const wanted = (requiresNewline ? anchor.slice(0, -1) : anchor).split("\n").map(withoutIndent);
  if (wanted.length > 32 || !wanted.some(line => line.length > 0)) return;

  const lines = text.split("\n", 8193);
  if (lines.length > 8192) return;
  const endsWithNewline = text.endsWith("\n");
  if (endsWithNewline) lines.pop();
  const normalized = lines.map(withoutIndent);
  const eligibleLines = lines.length - (requiresNewline && !endsWithNewline ? 1 : 0);
  const lastStart = eligibleLines - wanted.length;
  let start: number | undefined;
  for (let i = 0; i <= lastStart; i++) {
    if (anchoredAtStart && i > 0) break;
    if (!wanted.every((line, j) => normalized[i + j] === line)) continue;
    if (start !== undefined) return;
    start = i;
  }
  if (start === undefined) return;
  // The suggested page must fit the default reader, including a possible
  // BOM and a CR at each original line ending removed by lfView.
  const block = lines.slice(start, start + wanted.length).join("\n");
  if (Buffer.byteLength(block) + 3 + wanted.length > DEFAULT_READ_BYTES) return;
  return { offset: start + 1, limit: wanted.length };
}

/** Prefer the touched line's terminator, then the preceding line, then LF. */
function localEol(content: string, offset: number, newline = content.indexOf("\n", offset)): string {
  if (newline < 0) newline = content.lastIndexOf("\n", offset - 1);
  return newline > 0 && content[newline - 1] === "\r" ? "\r\n" : "\n";
}

function replacementEol(text: string, eol: string): string {
  return text.replace(/\r\n|\n/g, eol);
}

/**
 * Text-anchor replace. Defaults to first occurrence (backward compatible).
 * When `occurrence` is given, it must be within range or the call fails loudly
 * (never guesses). `replaceAll` replaces every occurrence.
 */
export function applyReplace(
  content: string,
  oldText: string,
  newText: string,
  options: ApplyReplaceOptions = {},
): ApplyResult {
  if (options.replaceAll && options.occurrence !== undefined) {
    return { ok: false, content, count: 0, matched: 0, error: "occurrence and replaceAll=true are mutually exclusive" };
  }
  if (oldText.length === 0) {
    return { ok: false, content, count: 0, matched: 0, error: "oldText must not be empty" };
  }
  const bom = content.startsWith("\ufeff") ? "\ufeff" : "";
  const body = content.slice(bom.length);
  const view = lfView(body);
  const includesBom = bom.length > 0 && oldText.startsWith(bom);
  const anchor = oldText.slice(includesBom ? bom.length : 0).replace(/\r\n/g, "\n");
  const first = anchor.length ? view.text.indexOf(anchor) : -1;
  if (options.requireUnique && !includesBom && first >= 0) {
    const error = duplicateAnchor(view.text, anchor, first, bom.length);
    if (error) return { ok: false, content, count: 0, matched: 2, ambiguous: true, error };
  }
  // Splice original blocks; each occurrence gets its own local EOL, so
  // replaceAll does not homogenize an existing mixed-EOL file.
  const occurrence = options.occurrence ?? 1;
  const replacement = includesBom && newText.startsWith(bom) ? newText.slice(bom.length) : newText;
  const hasLineBreak = replacement.includes("\n");
  let lineEnd = -1;
  let inserted = replacement;
  let matched = 0;
  let count = 0;
  let cursor = 0;
  const parts = [bom];
  const chunks: string[] = [];
  for (let index = first;
    index >= 0 && (!includesBom || index === 0);
    index = options.requireUnique || includesBom ? -1 : view.text.indexOf(anchor, index + anchor.length)) {
    matched++;
    if (!options.replaceAll && matched !== occurrence) continue;
    const start = view.nextOriginalOffset(index);
    const end = view.nextOriginalOffset(index + anchor.length);
    // Match starts advance monotonically. Reuse the rendered replacement
    // until the original line changes, even for many matches on a single line.
    if (hasLineBreak && start > lineEnd) {
      const newline = body.indexOf("\n", start);
      lineEnd = newline < 0 ? body.length : newline;
      inserted = replacementEol(replacement, localEol(body, start, newline));
    }
    parts.push(body.slice(cursor, start), inserted);
    // Dense replaceAll can produce millions of tiny slices. Join batches so
    // temporary array slots stay bounded independently of the match count.
    if (parts.length >= 4096) {
      chunks.push(parts.join(""));
      parts.length = 0;
    }
    cursor = end;
    count++;
  }
  if (matched === 0) {
    return {
      ok: false, content, count: 0, matched, error: "anchor not found",
      reread: indentationReadWindow(view.text, anchor, includesBom),
    };
  }
  if (count === 0) {
    return { ok: false, content, count, matched, error: `occurrence ${occurrence} out of range (file has ${matched})` };
  }
  parts.push(body.slice(cursor));
  chunks.push(parts.join(""));
  return { ok: true, content: chunks.join(""), count, matched };
}

/** A replacement anchored in the original file snapshot. */
export interface TextEdit {
  oldText: string;
  newText: string;
  /** If set, the exact anchor must start on this 1-based source line. */
  startLine?: number;
}
export const MAX_BATCH_EDITS = 64;

/** Locate only the requested lines in a single forward scan. */
function selectedLineOffsets(text: string, lines: Set<number>): Map<number, number> {
  const offsets = new Map<number, number>();
  let line = 1, offset = 0;
  for (const target of [...lines].sort((a, b) => a - b)) {
    while (line < target) {
      const end = text.indexOf("\n", offset);
      if (end < 0) return offsets;
      offset = end + 1;
      line++;
    }
    offsets.set(target, offset);
  }
  return offsets;
}

/** Snapshot matching and overlap rejection adapted from pi's
 * applyEditsToNormalizedContent (Copyright 2025 Mario Zechner, MIT).
 * Unlike pi, retain Harness's original byte offsets/local EOL and do not
 * perform fuzzy/Unicode matching. License: third_party/coding-tools/pi-LICENSE.
 * This pure preflight never returns a partially changed string on failure. */
export function applyBatchReplace(content: string, edits: readonly TextEdit[]): ApplyResult {
  const fail = (error: string): ApplyResult => ({ ok: false, content, count: 0, matched: 0, error });
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX_BATCH_EDITS) {
    return fail(`edits must contain 1..${MAX_BATCH_EDITS} replacements`);
  }
  const lines = new Set<number>();
  for (const [editIndex, edit] of edits.entries()) {
    if (!edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string" || !edit.oldText.length) {
      return fail(`edits[${editIndex}] requires nonempty oldText and string newText`);
    }
    if (edit.startLine !== undefined) {
      if (!Number.isSafeInteger(edit.startLine) || edit.startLine < 1) {
        return fail(`edits[${editIndex}].startLine must be a positive safe integer`);
      }
      lines.add(edit.startLine);
    }
  }
  const bom = content.startsWith("\ufeff") ? "\ufeff" : "";
  const body = content.slice(bom.length);
  const view = lfView(body);
  const offsets = selectedLineOffsets(view.text, lines);
  const planned: { start: number; end: number; text: string; editIndex: number }[] = [];
  for (const [editIndex, edit] of edits.entries()) {
    const includesBom = bom.length > 0 && edit.oldText.startsWith(bom);
    const anchor = edit.oldText.slice(includesBom ? bom.length : 0).replace(/\r\n/g, "\n");
    if (!anchor) return fail(`edits[${editIndex}] has an empty anchor after BOM removal`);
    let firstOffset = 0;
    let lastStart = Infinity;
    if (edit.startLine !== undefined) {
      const offset = offsets.get(edit.startLine);
      if (offset === undefined || offset === view.text.length) {
        return fail(`edits[${editIndex}].startLine ${edit.startLine} is outside the original snapshot`);
      }
      firstOffset = offset;
      const nextNewline = view.text.indexOf("\n", offset);
      lastStart = nextNewline === -1 ? view.text.length : nextNewline;
    }
    const first = view.text.indexOf(anchor, firstOffset);
    if (first < 0 || first > lastStart || (includesBom && first !== 0)) {
      if (edit.startLine !== undefined) {
        return fail(`edits[${editIndex}] anchor not found on line ${edit.startLine} in the original snapshot`);
      }
      return { ...fail(`edits[${editIndex}] anchor not found in the original snapshot`),
        reread: indentationReadWindow(view.text, anchor, includesBom) };
    }
    if (!includesBom) {
      const error = duplicateAnchor(view.text, anchor, first, bom.length, lastStart);
      if (error) return fail(`edits[${editIndex}] ${error}`);
    }
    const text = includesBom && edit.newText.startsWith(bom) ? edit.newText.slice(bom.length) : edit.newText;
    planned.push({ start: first, end: first + anchor.length, text, editIndex });
  }
  planned.sort((a, b) => a.start - b.start);
  for (let i = 1; i < planned.length; i++) {
    const previous = planned[i - 1]!, current = planned[i]!;
    if (previous.end > current.start) return fail(`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap; merge them into one edit`);
  }
  const parts = [bom];
  const batchSpans: ReplacementSpan[] = [];
  let cursor = 0;
  for (const edit of planned) {
    const start = view.nextOriginalOffset(edit.start);
    const end = view.nextOriginalOffset(edit.end);
    const replacement = edit.text.includes("\n") ? replacementEol(edit.text, localEol(body, start)) : edit.text;
    parts.push(body.slice(cursor, start), replacement);
    if (end - start !== replacement.length || !body.startsWith(replacement, start)) {
      batchSpans.push({ start: bom.length + start, end: bom.length + end, insertedLength: replacement.length });
    }
    cursor = end;
  }
  parts.push(body.slice(cursor));
  const next = parts.join("");
  if (next === content) return fail("batch replacements produced no change");
  return { ok: true, content: next, count: planned.length, matched: planned.length, batchSpans };
}

/** Structured line-range edit: replace lines [lineStart..lineEnd] (1-based,
 *  inclusive) with `replacement` (which may span multiple lines). */
export function applyLineRange(
  content: string,
  lineStart: number,
  lineEnd: number,
  replacement: string,
): ApplyResult {
  if (!Number.isInteger(lineStart) || !Number.isInteger(lineEnd)) {
    return { ok: false, content, count: 0, matched: 0, error: "lineStart/lineEnd must be integers" };
  }
  if (lineStart < 1 || lineEnd < lineStart) {
    return {
      ok: false,
      content,
      count: 0,
      matched: 0,
      error: `invalid line range [${lineStart}, ${lineEnd}]`,
    };
  }
  const bom = content.startsWith("\ufeff") ? "\ufeff" : "";
  const body = content.slice(bom.length);
  // Keep the trailing empty logical line. Stop once the next line's
  // offset is known, or use EOF when the requested end must be clamped.
  let line = 1;
  let offset = 0;
  let startOffset: number | undefined;
  for (; line <= lineEnd; line++) {
    if (line === lineStart) startOffset = offset;
    const newline = body.indexOf("\n", offset);
    if (newline < 0) break;
    offset = newline + 1;
  }
  const hasFollowingLine = line > lineEnd;
  const start = startOffset ?? body.length;
  const end = hasFollowingLine ? offset : body.length;
  const removedCount = Math.max(0, Math.min(lineEnd, line) - lineStart + 1);
  const eol = localEol(body, start);
  let inserted = replacementEol(bom && start === 0 && replacement.startsWith(bom) ? replacement.slice(bom.length) : replacement, eol);
  let head = body.slice(0, start);
  if (inserted.length > 0) {
    if (startOffset === undefined) {
      // Preserve the legacy out-of-bounds start behavior: append a new line.
      inserted = eol + inserted;
    } else if (hasFollowingLine) {
      // The final touched line separates replacement from the untouched tail.
      const boundary = body[end - 2] === "\r" ? "\r\n" : "\n";
      inserted += boundary;
    } else if (body.endsWith("\n") && !inserted.endsWith("\n")) {
      // Replacing through EOF retains the original terminal newline.
      inserted += body.endsWith("\r\n") ? "\r\n" : "\n";
    }
  } else if (!hasFollowingLine && !body.endsWith("\n") && head.endsWith("\n")) {
    // Removing the final unterminated line keeps the preceding line
    // unterminated, as in the existing LF range API.
    head = head.slice(0, head.endsWith("\r\n") ? -2 : -1);
  }
  return {
    ok: true,
    content: bom + head + inserted + body.slice(end),
    count: removedCount,
    matched: 0,
  };
}

/**
 * Bounded before/after preview. Scan line boundaries without retaining an
 * array for every line: short/empty-line generated files can have millions
 * of lines in a few MiB. Preserve the existing prefix/suffix and EOF semantics.
 * Emit at most maxLines per side; long lines retain bounded, detached head/tail
 * text with an explicit truncation marker. This is a preview, not verification.
 */
export function lineDiff(
  before: string, after: string, maxLines = 6, batchSpans: readonly ReplacementSpan[] = [],
): string[] {
  if (before === after) return ["(no change)"];
  const removed: string[] = [], added: string[] = [];
  let removedCount = 0, addedCount = 0;
  function collect(oldText: string, newText: string) {
    if (oldText === newText) return;
    const bounds = changedLineBounds(oldText, newText);
    removedCount += appendDiffLines(oldText, bounds.beforeStart, bounds.beforeEnd, "- ", maxLines, removed);
    addedCount += appendDiffLines(newText, bounds.afterStart, bounds.afterEnd, "+ ", maxLines, added);
  }

  // An untouched LF separates consecutive replacement windows, even when a
  // neighboring edit adds or removes lines. Skip complete lines inside that
  // gap and retain each partial edge in its respective comparison.
  let oldStart = 0, newStart = 0, delta = 0;
  for (let i = 1; i < batchSpans.length; i++) {
    const previous = batchSpans[i - 1]!;
    delta += previous.insertedLength - (previous.end - previous.start);
    const gap = before.slice(previous.end, batchSpans[i]!.start);
    const firstLF = gap.indexOf("\n");
    if (firstLF < 0) continue;
    const lastLF = gap.lastIndexOf("\n");
    const oldEnd = previous.end + firstLF + 1;
    collect(before.slice(oldStart, oldEnd), after.slice(newStart, oldEnd + delta));
    oldStart = previous.end + lastLF + 1;
    newStart = oldStart + delta;
  }
  collect(before.slice(oldStart), after.slice(newStart));
  if (removedCount > removed.length) removed.push(`…${removedCount} line(s) removed`);
  if (addedCount > added.length) added.push(`…${addedCount} line(s) added`);
  return [...removed, ...added];
}

function lineEnd(text: string, start: number): number {
  const end = text.indexOf("\n", start);
  return end < 0 ? text.length : end;
}

function changedLineBounds(before: string, after: string) {
  let beforeStart = 0, afterStart = 0;
  while (beforeStart <= before.length && afterStart <= after.length) {
    const b = lineEnd(before, beforeStart), a = lineEnd(after, afterStart);
    if (b - beforeStart !== a - afterStart || before.slice(beforeStart, b) !== after.slice(afterStart, a)) break;
    beforeStart = b + 1; afterStart = a + 1;
  }
  let beforeEnd = before.length, afterEnd = after.length;
  while (beforeEnd >= beforeStart && afterEnd >= afterStart) {
    // lastIndexOf(..., -1) clamps to zero, so an empty first line needs
    // an explicit boundary rather than accidentally including its LF.
    const b = beforeEnd === 0 ? 0 : before.lastIndexOf("\n", beforeEnd - 1) + 1;
    const a = afterEnd === 0 ? 0 : after.lastIndexOf("\n", afterEnd - 1) + 1;
    if (beforeEnd - b !== afterEnd - a || before.slice(b, beforeEnd) !== after.slice(a, afterEnd)) break;
    beforeEnd = b - 1; afterEnd = a - 1;
  }
  return { beforeStart, beforeEnd, afterStart, afterEnd };
}

function previewDiffLine(line: string): string {
  // Joining bounded code points detaches substrings from a potentially huge
  // original backing string. Do not split a surrogate pair at either edge.
  const copy = (text: string) => Array.from(text).join("");
  if (line.length <= 1024) return copy(line);
  const head = line.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "");
  const tail = line.slice(-512).replace(/^[\uDC00-\uDFFF]/, "");
  return copy(head) + " … [truncated] … " + copy(tail);
}

function appendDiffLines(
  text: string, start: number, end: number, prefix: string, maxLines: number, output: string[],
): number {
  let count = 0;
  for (let cursor = start; cursor <= end;) {
    const next = Math.min(lineEnd(text, cursor), end);
    if (output.length < maxLines) output.push(prefix + previewDiffLine(text.slice(cursor, next)));
    count++;
    cursor = next + 1;
  }
  return count;
}
