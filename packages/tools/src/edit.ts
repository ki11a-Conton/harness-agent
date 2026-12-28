import { constants as bufferConstants } from "node:buffer";
import { createEditLocator, MAX_RECOVERY_ANCHOR, type EditReadWindow } from "./edit-recovery.js";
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
  /** Prepared while the normalized view is available, without retaining every match. */
  replaceAllDiff?: string[];
  ambiguous?: true;
  /** Diagnostic read window only; it never authorizes a replacement. */
  reread?: EditReadWindow;
  /** Index into the submitted batch, or zero for a single missing anchor. */
  missingAnchorIndex?: number;
  rereadRanges?: { editIndex: number; startLine: number; endLine: number }[];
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
  return { text: chunks.join(""), nextOriginalOffset: offsetCursor(content, nextCr) };
}

/** Monotone cursor over disjoint spans in the LF view. At LF the original
 * boundary precedes CR; just past LF it includes CR. */
function offsetCursor(content: string, nextCr = content.indexOf("\r\n")) {
  let removed = 0;
  return (index: number) => {
    while (nextCr >= 0 && nextCr - removed < index) {
      removed++;
      nextCr = content.indexOf("\r\n", nextCr + 2);
    }
    return index + removed;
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

/** Prefer the touched line's terminator, then the preceding line, then LF. */
function localEol(content: string, offset: number, newline = content.indexOf("\n", offset)): string {
  if (newline < 0) newline = content.lastIndexOf("\n", offset - 1);
  return newline > 0 && content[newline - 1] === "\r" ? "\r\n" : "\n";
}

function breakCount(text: string): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

/** Choose where to insert/skip the surplus terminators. Moving the split
 * one line later exchanges one shifted match for one positional match.
 * Maximize unchanged lines, preferring positional order on ties. The three
 * cursors move only forward, even for a block of millions of empty lines. */
function alignedPrefix(short: string, long: string, delta: number): number {
  let shifted = 0;
  for (let i = 0; i < delta; i++) shifted = long.indexOf("\n", shifted) + 1;
  let pos = 0, line = 0, best = 0, score = 0, peak = 0;
  for (let start = 0, lf = short.indexOf("\n"); lf >= 0; lf = short.indexOf("\n", start)) {
    const value = short.slice(start, short[lf - 1] === "\r" ? lf - 1 : lf);
    const posLF = long.indexOf("\n", pos), shiftedLF = long.indexOf("\n", shifted);
    if (posLF - pos - Number(long[posLF - 1] === "\r") === value.length && long.startsWith(value, pos)) score++;
    if (shiftedLF - shifted - Number(long[shiftedLF - 1] === "\r") === value.length && long.startsWith(value, shifted)) score--;
    line++;
    if (score >= peak) { best = line; peak = score; }
    start = lf + 1;
    pos = posLF + 1;
    shifted = shiftedLF + 1;
  }
  return best;
}

/** A copied read may mix LF and CRLF. Map each original separator once,
 * using the local EOL at the insertion point for additional lines. */
function replacementEol(text: string, original: string, fallback: string, boundary?: string): string {
  if (!text.includes("\n") || text === original) return text;
  let extra = breakCount(text) - breakCount(original);
  const split = extra > 0 ? alignedPrefix(original, text, extra)
    : extra < 0 ? alignedPrefix(text, original, -extra) : 0;
  let oldLF = original.indexOf("\n"), line = 0, eol = fallback;
  let cursor = 0;
  const chunks: string[] = [], parts: string[] = [];
  for (let lf = text.indexOf("\n"); lf >= 0; lf = text.indexOf("\n", lf + 1)) {
    const cr = text[lf - 1] === "\r";
    const end = cr ? lf - 1 : lf;
    if (line === split) {
      while (extra < 0) { oldLF = original.indexOf("\n", oldLF + 1); extra++; }
    }
    // Whole-line edits know the selected last line's terminator. Reuse it
    // when growing that line instead of inheriting a different inner EOL.
    if (oldLF >= 0) eol = original[oldLF - 1] === "\r" ? "\r\n" : "\n";
    else if (boundary) eol = boundary;
    if (cr !== (eol === "\r\n")) {
      parts.push(text.slice(cursor, end), eol);
      cursor = lf + 1;
      // Bound temporary fragments even for millions of short lines.
      if (parts.length >= 4096) { chunks.push(parts.join("")); parts.length = 0; }
    }
    if (line >= split && extra > 0) extra--;
    else oldLF = original.indexOf("\n", oldLF + 1);
    line++;
  }
  if (!cursor) return text;
  parts.push(text.slice(cursor));
  chunks.push(parts.join(""));
  return chunks.join("");
}

/** Both passes visit disjoint matches in order. Reuse the rendered
 * replacement until the original line changes. */
function replacementRenderer(body: string, replacement: string) {
  if (!replacement.includes("\n")) return () => replacement;
  let lineEnd = -1, inserted = replacement;
  return (start: number, end: number) => {
    if (start > lineEnd) {
      const newline = body.indexOf("\n", start);
      lineEnd = newline < 0 ? body.length : newline;
      inserted = replacementEol(replacement, body.slice(start, end), localEol(body, start, newline));
    }
    return inserted;
  };
}

/** Only preflight size if a dense replaceAll could exceed V8's hard limit.
 * Count real disjoint matches, untouched gaps and locally rendered EOLs.
 * Return the match count on overflow without joining any output chunks. */
function oversizedReplaceAll(body: string, bomLength: number, text: string, first: number, anchor: string, replacement: string): number | undefined {
  const limit = bufferConstants.MAX_STRING_LENGTH;
  const growth = replacement.length * (replacement.includes("\n") ? 2 : 1) - anchor.length;
  const maxMatches = Math.floor((text.length - first) / anchor.length);
  if (body.length + bomLength + growth * maxMatches <= limit) return;

  const offset = offsetCursor(body);
  const render = replacementRenderer(body, replacement);
  let length = bomLength, cursor = 0, matched = 0;
  for (let index = first; index >= 0; index = text.indexOf(anchor, index + anchor.length)) {
    matched++;
    if (length > limit) continue;
    const start = offset(index), end = offset(index + anchor.length);
    length += start - cursor + render(start, end).length;
    cursor = end;
  }
  if (length + body.length - cursor > limit) return matched;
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
  if (options.replaceAll && first >= 0 && !includesBom && !options.requireUnique) {
    const overflow = oversizedReplaceAll(body, bom.length, view.text, first, anchor, replacement);
    if (overflow !== undefined) return {
      ok: false, content, count: 0, matched: overflow,
      error: "replaceAll would exceed the Node.js string length limit; narrow the edit or shorten the replacement. No writes made",
    };
  }
  const render = replacementRenderer(body, replacement);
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
    parts.push(body.slice(cursor, start), render(start, end));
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
      ok: false, content, count: 0, matched, error: "anchor not found", missingAnchorIndex: 0,
      reread: createEditLocator(view.text)(anchor, includesBom)?.window,
    };
  }
  if (count === 0) {
    return { ok: false, content, count, matched, error: `occurrence ${occurrence} out of range (file has ${matched})` };
  }
  parts.push(body.slice(cursor));
  chunks.push(parts.join(""));
  const next = chunks.join("");
  const result: ApplyResult = { ok: true, content: next, count, matched };
  if (count > 1 && body.includes("\n") && next !== content) {
    // Replay the selected, non-overlapping matches on the same LF view.
    // Keeping an array of spans here would cost millions of objects for a
    // dense replaceAll. Fresh monotone cursors recover the original widths,
    // including each match's own CRLF rendering, without storing them.
    function* spans(): Generator<ReplacementSpan> {
      const offset = offsetCursor(body);
      const render = replacementRenderer(body, replacement);
      for (let i = first; i >= 0; i = view.text.indexOf(anchor, i + anchor.length)) {
        const start = offset(i), end = offset(i + anchor.length);
        yield { start: bom.length + start, end: bom.length + end, insertedLength: render(start, end).length };
      }
    }
    result.replaceAllDiff = lineDiff(content, next, undefined, spans());
  }
  return result;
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
  // Keep the original failure if a later edit cannot join the recovery request.
  let firstMiss: ApplyResult | undefined;
  const fail = (error: string, missingAnchorIndex?: number): ApplyResult =>
    firstMiss ?? { ok: false, content, count: 0, matched: 0, error, missingAnchorIndex };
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
  const hints: NonNullable<ApplyResult["rereadRanges"]> = [];
  let remaining = DEFAULT_READ_BYTES;
  let locate: ReturnType<typeof createEditLocator> | undefined;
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
      const where = edit.startLine === undefined ? "" : ` on line ${edit.startLine}`;
      const miss = fail(`edits[${editIndex}] anchor not found${where} in the original snapshot`, editIndex);
      locate ??= createEditLocator(view.text);
      const location = locate(anchor, includesBom, edit.startLine);
      if (!location || location.bytes > remaining) return miss;
      const { offset, limit } = location.window;
      if (!firstMiss) {
        firstMiss = { ...miss, reread: location.window };
        // Limit additional preflight work and keep the suggestion short.
        if (edits.length > 8 || edits.some(e => e.oldText.length > MAX_RECOVERY_ANCHOR)) return firstMiss;
      }
      remaining -= location.bytes;
      hints.push({ editIndex, startLine: offset, endLine: offset + limit - 1 });
      continue;
    }
    if (!includesBom) {
      const error = duplicateAnchor(view.text, anchor, first, bom.length, lastStart);
      if (error) return fail(`edits[${editIndex}] ${error}`);
    }
    const text = includesBom && edit.newText.startsWith(bom) ? edit.newText.slice(bom.length) : edit.newText;
    planned.push({ start: first, end: first + anchor.length, text, editIndex });
  }
  if (firstMiss) {
    hints.sort((a, b) => a.startLine - b.startLine);
    if (hints.length < 2 || hints.some((hint, i) => i > 0 && hint.startLine <= hints[i - 1]!.endLine)) return firstMiss;
    return { ...firstMiss, reread: undefined, rereadRanges: hints };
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
    const replacement = edit.text.includes("\n") ? replacementEol(edit.text, body.slice(start, end), localEol(body, start)) : edit.text;
    parts.push(body.slice(cursor, start), replacement);
    if (end - start !== replacement.length || !body.startsWith(replacement, start)) {
      batchSpans.push({ start: bom.length + start, end: bom.length + end, insertedLength: replacement.length });
    }
    cursor = end;
  }
  parts.push(body.slice(cursor));
  const next = parts.join("");
  if (next === content) return fail("batch replacements produced no change");
  return { ok: true, content: next, count: batchSpans.length, matched: planned.length, batchSpans };
}

export interface LineEdit {
  /** Physical lines in the original versioned read, 1-based and inclusive. */
  startLine: number;
  endLine: number;
  replacement: string;
}

/** Keep coordinates in the original snapshot even when a replacement adds
 * lines. Only requested boundaries are indexed, independent of file length. */
export function applyLineEdits(content: string, edits: readonly LineEdit[]): ApplyResult {
  const fail = (error: string): ApplyResult => ({ ok: false, content, count: 0, matched: 0, error });
  if (!Array.isArray(edits) || !edits.length || edits.length > MAX_BATCH_EDITS)
    return fail(`lineEdits must contain 1..${MAX_BATCH_EDITS} ranges`);
  const lines = new Set<number>();
  for (const [index, edit] of edits.entries()) {
    if (!edit || !Number.isSafeInteger(edit.startLine) || !Number.isSafeInteger(edit.endLine)
      || edit.startLine < 1 || edit.endLine < edit.startLine || typeof edit.replacement !== "string")
      return fail(`lineEdits[${index}] requires 1 <= startLine <= endLine and a string replacement`);
    lines.add(edit.startLine);
    lines.add(edit.endLine);
  }
  const ordered = edits.map((edit, index) => ({ ...edit, index })).sort((a, b) => a.startLine - b.startLine);
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!, next = ordered[i]!;
    if (next.startLine <= prev.endLine)
      return fail(`lineEdits[${prev.index}] and lineEdits[${next.index}] overlap; merge them into one range`);
  }

  const bom = content.startsWith("\ufeff") ? "\ufeff" : "";
  const body = content.slice(bom.length);
  const offsets = selectedLineOffsets(body, lines);
  const planned: { start: number; end: number; text: string }[] = [];
  let count = 0;
  for (const edit of ordered) {
    const last = offsets.get(edit.endLine);
    if (last === undefined || (last === body.length && (!content.length || body.endsWith("\n"))))
      return fail(`lineEdits[${edit.index}] extends beyond EOF. No writes made. Check the range with read_file`);
    let start = offsets.get(edit.startLine)!;
    const lf = body.indexOf("\n", last);
    // For a replacement, leave the final separator in the untouched tail.
    let end = lf < 0 ? body.length : lf - Number(body[lf - 1] === "\r");
    const raw = bom && start === 0 && edit.replacement.startsWith(bom) ? edit.replacement.slice(1) : edit.replacement;
    const boundary = lf < 0 ? undefined : body.slice(end, lf + 1);
    const text = replacementEol(raw, body.slice(start, end), localEol(body, start), boundary);
    if (!text) {
      // Deleting consecutive final lines must consume only one preceding
      // separator when the original file had no final newline.
      const previous = planned.at(-1);
      if (previous?.text === "" && previous.end === start) {
        start = previous.start;
        planned.pop();
      }
      if (lf >= 0) end = lf + 1;
      else if (start > 0) start -= body[start - 2] === "\r" ? 2 : 1;
    }
    if (end - start === text.length && body.startsWith(text, start)) continue;
    count += edit.endLine - edit.startLine + 1;
    planned.push({ start, end, text });
  }

  const parts = [bom];
  const batchSpans: ReplacementSpan[] = [];
  let cursor = 0;
  for (const { start, end, text } of planned) {
    parts.push(body.slice(cursor, start), text);
    batchSpans.push({ start: bom.length + start, end: bom.length + end, insertedLength: text.length });
    cursor = end;
  }
  parts.push(body.slice(cursor));
  const next = parts.join("");
  if (next === content) return fail("lineEdits produced no change; no writes made");
  return { ok: true, content: next, count, matched: edits.length, batchSpans };
}

/** Structured line-range edit: replace lines [lineStart..lineEnd] (1-based,
 *  inclusive) with `replacement` (which may span multiple lines). */
export function applyLineRange(
  content: string,
  lineStart: number,
  lineEnd: number,
  replacement: string,
  options: { requireExistingLines?: boolean } = {},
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
  // Strict ranges use the same physical lines as read_file. At EOF the
  // cursor can be on an empty file or just after the last LF. Neither is
  // an extra writable line. Compatibility mode keeps append and clamping.
  if (options.requireExistingLines && !hasFollowingLine) {
    const totalLines = content.length === 0 || body.endsWith("\n") ? line - 1 : line;
    if (lineEnd > totalLines) {
      return { ok: false, content, count: 0, matched: 0,
        error: `line range [${lineStart}, ${lineEnd}] extends beyond EOF (${totalLines} lines). No writes made. Check the range with read_file` };
    }
  }
  const start = startOffset ?? body.length;
  const end = hasFollowingLine ? offset : body.length;
  const removedCount = Math.max(0, Math.min(lineEnd, line) - lineStart + 1);
  const eol = localEol(body, start);
  const text = bom && start === 0 && replacement.startsWith(bom) ? replacement.slice(bom.length) : replacement;
  // The boundary with the untouched tail (or retained final newline) is
  // appended separately, so it cannot participate in internal line alignment.
  const retainEnd = hasFollowingLine || (body.endsWith("\n") && !text.endsWith("\n"));
  const boundary = retainEnd ? (body[end - 2] === "\r" ? "\r\n" : "\n") : "";
  let inserted = replacementEol(text, body.slice(start, end - boundary.length), eol, boundary);
  let head = body.slice(0, start);
  if (inserted.length > 0) {
    if (startOffset === undefined) {
      // Preserve the legacy out-of-bounds start behavior: append a new line.
      inserted = eol + inserted;
    } else {
      inserted += boundary;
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
  before: string, after: string, maxLines = 6, spans: Iterable<ReplacementSpan> = [],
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
  let oldStart = 0, newStart = 0, delta = 0, previousEnd: number | undefined;
  for (const span of spans) {
    if (previousEnd !== undefined) {
      const gap = before.slice(previousEnd, span.start);
      const firstLF = gap.indexOf("\n");
      if (firstLF >= 0) {
        const oldEnd = previousEnd + firstLF + 1;
        collect(before.slice(oldStart, oldEnd), after.slice(newStart, oldEnd + delta));
        oldStart = previousEnd + gap.lastIndexOf("\n") + 1;
        newStart = oldStart + delta;
      }
    }
    previousEnd = span.end;
    delta += span.insertedLength - (span.end - span.start);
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
