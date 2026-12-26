import { utf8Prefix } from "./process/utf8-output.js";

// Reserve 1 KiB of the 32 KiB response for the envelope and scan summary.
export const GREP_CONTEXT_HIT_BYTES = 23 * 1024;
const CONTEXT_BYTES = 8 * 1024;
const CONTEXT_LINE_BYTES = 768;

export interface GrepContextLine {
  file: string;
  line: number;
  text: string;
  truncated?: true;
}

interface Candidate {
  row: GrepContextLine;
  bytes: number;
  fileOrder: number;
  rank: number;
}

/** Build ordered, nonoverlapping context from the same text as the matches. */
export class GrepContext {
  private readonly kept: Candidate[] = [];
  private nextFile = 0;
  truncated = false;
  private remainingBytes = CONTEXT_BYTES;
  private exhausted = false;

  constructor(private readonly beforeRadius: number, private readonly sampleAcrossFiles = false,
    private readonly afterRadius = beforeRadius) {}

  get lines(): GrepContextLine[] {
    // Ranking only decides what survives overflow, never the presentation order.
    return [...this.kept].sort((a, b) => a.fileOrder - b.fileOrder || a.row.line - b.row.line).map(c => c.row);
  }

  collect(file: string, source: readonly string[], matches: readonly { line: number }[]): void {
    if (this.exhausted || matches.length === 0) return;
    const fileOrder = this.nextFile++;
    let rank = 0;
    for (const neighbor of this.neighbors(source.length, matches)) {
      const raw = source[neighbor - 1]!;
      const prefix = utf8Prefix(raw, CONTEXT_LINE_BYTES);
      // utf8Prefix already detaches clipped text. Detach a whole neighbor
      // as well so retaining it cannot keep its source file alive.
      const text = prefix.length === raw.length ? Buffer.from(raw, "utf8").toString("utf8") : prefix;
      const row: GrepContextLine = { file, line: neighbor, text, ...(text.length < raw.length ? { truncated: true } : {}) };
      const bytes = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
      if (row.truncated) this.truncated = true;
      if (!this.sampleAcrossFiles && bytes > this.remainingBytes) {
        // Preserve the original source-order prefix for ordinary searches.
        this.truncated = true;
        this.exhausted = true;
        return;
      }
      this.retain({ row, bytes, fileOrder, rank: this.sampleAcrossFiles ? rank++ : 0 });
    }
  }

  // Take a first neighbor per sampled file before a second, etc. Equal ranks
  // keep traversal order. Never evict rows unless the incoming one will fit.
  private retain(candidate: Candidate): void {
    let available = this.remainingBytes, end = this.kept.length;
    if (candidate.bytes > available) this.truncated = true;
    while (candidate.bytes > available && end > 0 && this.kept[end - 1]!.rank > candidate.rank) {
      available += this.kept[--end]!.bytes;
    }
    if (candidate.bytes > available) return;
    this.kept.length = end;
    while (end > 0 && this.kept[end - 1]!.rank > candidate.rank) end--;
    this.kept.splice(end, 0, candidate);
    this.remainingBytes = available - candidate.bytes;
  }

  private *neighbors(size: number, matches: readonly { line: number }[]): Generator<number> {
    const seen = new Set(matches.map(match => match.line));
    if (this.sampleAcrossFiles) {
      for (let distance = 1; distance <= Math.max(this.beforeRadius, this.afterRadius); distance++) {
        for (const { line } of matches) {
          const neighbors = [
            ...(distance <= this.beforeRadius ? [line - distance] : []),
            ...(distance <= this.afterRadius ? [line + distance] : []),
          ];
          for (const neighbor of neighbors) {
            if (neighbor < 1 || neighbor > size || seen.has(neighbor)) continue;
            seen.add(neighbor);
            yield neighbor;
          }
        }
      }
      return;
    }
    let visitedThrough = 0;
    for (const { line } of matches) {
      const start = Math.max(1, line - this.beforeRadius, visitedThrough + 1);
      const end = Math.min(size, line + this.afterRadius);
      for (let neighbor = start; neighbor <= end; neighbor++) {
        if (!seen.has(neighbor)) yield neighbor;
      }
      visitedThrough = end;
    }
  }
}
