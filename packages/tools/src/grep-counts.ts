import type { GrepScanSummary } from "./navigate.js";

export interface GrepCount {
  file: string;
  matchingLines: number;
}

export interface GrepCountOutput {
  counts: GrepCount[];
  summary: GrepScanSummary & {
    /** Coverage of eligible text sources, independent of the displayed ranking. */
    scanComplete: boolean;
    matchingFiles: number;
    matchingLines: number;
  };
}

function compare(a: GrepCount, b: GrepCount): number {
  return b.matchingLines - a.matchingLines || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
}

/** Accumulate totals over the whole selected scope. After each block of K
 * new rows, only the best K can still reach the final ranking. */
export class GrepCounts {
  private readonly rows: GrepCount[] = [];
  private matchingFiles = 0;
  private matchingLines = 0;

  constructor(private readonly limit: number) {}

  add(file: string, matchingLines: number): void {
    if (matchingLines === 0) return;
    this.matchingFiles++;
    this.matchingLines += matchingLines;
    this.rows.push({ file, matchingLines });
    if (this.rows.length >= 2 * this.limit) {
      this.rows.sort(compare);
      this.rows.length = this.limit;
    }
  }

  finish(summary: GrepScanSummary, byteLimit: number): GrepCountOutput {
    const scanComplete = summary.complete;
    this.rows.sort(compare);
    const counts: GrepCount[] = [];
    let bytes = 2; // array brackets
    for (const row of this.rows) {
      if (counts.length >= this.limit) break;
      bytes += Buffer.byteLength(JSON.stringify(row)) + (counts.length ? 1 : 0);
      if (bytes > byteLimit) {
        summary.outputLimitReached = true;
        break;
      }
      counts.push(row);
    }
    if (counts.length < this.matchingFiles) {
      summary.limitReached = true;
      summary.complete = false;
    }
    return { counts, summary: { ...summary, scanComplete, matchingFiles: this.matchingFiles, matchingLines: this.matchingLines } };
  }
}
