import { Worker } from "node:worker_threads";

/** Total time budget per grep operation, including all selected files. */
export const REGEX_SEARCH_BUDGET_MS = 5000;

export interface GrepMatchPosition { line: number; column: number; matchLength: number }
interface PendingScan<T> { resolve: (matches: T) => void; reject: (error: Error) => void }
export interface SymbolMatch { line: number; kind: string; name: string; text: string; truncated?: true }

// Pure computation only: this worker has no filesystem, child-process, or
// network operations. A data URL makes plain Node dist, development loaders,
// and the portable release use the same self-contained worker implementation.
const SOURCE = String.raw`
import { parentPort, workerData } from "node:worker_threads";
const expression = workerData.mode === "symbols" ? null : new RegExp(workerData.pattern, workerData.caseSensitive ? "" : "i");
const symbols = workerData.mode === "symbols" ? workerData.patterns.map(p => ({ kind: p.kind, expression: new RegExp(p.source, p.flags.includes("d") ? p.flags : p.flags + "d") })) : null;
const want = workerData.want ? new RegExp(workerData.want, "i") : null;
parentPort.on("message", ({ text, maxHits }) => {
  if (symbols) {
    const matches = [];
    const seen = new Set();
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
    const lineAt = offset => {
      let lo = 0, hi = lineStarts.length;
      while (lo + 1 < hi) { const mid = (lo + hi) >>> 1; if (lineStarts[mid] <= offset) lo = mid; else hi = mid; }
      return lo + 1;
    };
    for (const { kind, expression: scanner } of symbols) {
      scanner.lastIndex = 0;
      let found;
      while (matches.length < maxHits && (found = scanner.exec(text)) !== null) {
        if (!want || want.test(found[1])) {
          // A declaration can span lines before the captured name, e.g. a Go receiver.
          const nameStart = found.indices[1][0];
          const line = lineAt(nameStart);
          const key = JSON.stringify([line, found[1]]);
          if (!seen.has(key)) {
            seen.add(key);
            const matched = found[0], name = found[1], cap = workerData.maxLine;
            if (matched.length <= cap) {
              matches.push({ line, kind, name, text: matched });
            } else {
              const context = Math.floor(Math.max(0, cap - name.length) / 2);
              let start = Math.max(0, Math.min(matched.length - cap, nameStart - found.index - context));
              if (start > 0 && /[\uDC00-\uDFFF]/u.test(matched[start])) start++;
              let end = Math.min(matched.length, start + cap);
              if (end > start && /[\uD800-\uDBFF]/u.test(matched[end - 1])) end--;
              matches.push({ line, kind, name, text: matched.slice(start, end), truncated: true });
            }
          }
        }
        if (found[0].length === 0) scanner.lastIndex++;
      }
      if (matches.length >= maxHits) break;
    }
    parentPort.postMessage(matches);
    return;
  }
  const lines = text.split(/\r?\n/);
  // EOF is a boundary, including in an empty file. Only search physical lines.
  if (lines.at(-1) === "") lines.pop();
  if (workerData.mode === "count") {
    // Keep only the scalar. Even a small source can match half a million
    // empty lines, which must not become a position array or an IPC payload.
    let count = 0;
    for (const line of lines) {
      if (count >= maxHits) break;
      if (expression.test(line)) count++;
    }
    parentPort.postMessage(count);
    return;
  }
  const matches = [];
  for (let i = 0; i < lines.length && matches.length < maxHits; i++) {
    const match = expression.exec(lines[i]);
    if (match) matches.push({ line: i + 1, column: match.index + 1, matchLength: match[0].length });
  }
  parentPort.postMessage(matches);
});
`;

/** Isolate potentially exponential model-supplied regex from the UI/runtime
 * event loop. One worker and one budget cover an entire multi-file grep.
 * Permission and filesystem selection remain in ToolOrchestrator/navigate. */
class RegexComputeWorker<T> {
  private readonly worker: Worker;
  private readonly timer: ReturnType<typeof setTimeout>;
  private pending?: PendingScan<T>;
  private failure?: Error;
  private termination?: Promise<number>;
  private readonly onAbort: () => void;

  constructor(workerData: Record<string, unknown>, private readonly signal?: AbortSignal, budgetMs = REGEX_SEARCH_BUDGET_MS) {
    signal?.throwIfAborted();
    this.worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(SOURCE)}`), { workerData });
    this.onAbort = () => this.stop(new Error("regex search cancelled"));
    this.timer = setTimeout(() => this.stop(new Error(
      workerData.mode === "symbols"
        ? `REGEX_SEARCH_LIMIT: symbol heuristics exceeded the ${budgetMs}ms total search budget; narrow the selected path or use grep_search with literal=true. No complete negative result is available.`
        : `REGEX_SEARCH_LIMIT: regex computation exceeded the ${budgetMs}ms total search budget; simplify the expression or use literal=true. No complete negative result is available.`,
    )), budgetMs);
    this.worker.on("message", (matches: T) => {
      const pending = this.pending; this.pending = undefined; pending?.resolve(matches);
    });
    this.worker.on("error", error => this.stop(new Error(`REGEX_SEARCH_WORKER_ERROR: ${error instanceof Error ? error.message : String(error)}`)));
    this.worker.on("exit", code => {
      if (!this.termination) this.stop(new Error(`REGEX_SEARCH_WORKER_ERROR: worker exited unexpectedly (${code})`));
    });
    signal?.addEventListener("abort", this.onAbort, { once: true });
    if (signal?.aborted) this.onAbort();
  }

  private stop(error: Error): void {
    if (!this.failure) this.failure = error;
    clearTimeout(this.timer);
    this.signal?.removeEventListener("abort", this.onAbort);
    const pending = this.pending; this.pending = undefined; pending?.reject(this.failure);
    if (!this.termination) this.termination = this.worker.terminate();
  }

  async scan(text: string, maxHits: number): Promise<T> {
    this.signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    if (this.pending) throw new Error("regex scanner accepts sequential files only");
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      try { this.worker.postMessage({ text, maxHits }); }
      catch (error) { this.stop(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  async close(): Promise<void> {
    this.stop(new Error("regex scanner closed"));
    await this.termination;
  }
}

export class RegexScanner extends RegexComputeWorker<GrepMatchPosition[]> {
  constructor(pattern: string, caseSensitive: boolean, signal?: AbortSignal, budgetMs = REGEX_SEARCH_BUDGET_MS) {
    super({ mode: "grep", pattern, caseSensitive }, signal, budgetMs);
  }
}

export class RegexCountScanner extends RegexComputeWorker<number> {
  constructor(pattern: string, caseSensitive: boolean, signal?: AbortSignal, budgetMs = REGEX_SEARCH_BUDGET_MS) {
    super({ mode: "count", pattern, caseSensitive }, signal, budgetMs);
  }

  count(text: string): Promise<number> {
    // Every physical line consumes at least one code unit, even a bare LF.
    return this.scan(text, text.length);
  }
}

/** The existing heuristic symbol patterns can backtrack too; isolate their
 * global scans under exactly the same lifecycle and total budget as grep. */
export class SymbolRegexScanner extends RegexComputeWorker<SymbolMatch[]> {
  constructor(patterns: ReadonlyArray<{ label: string; re: RegExp }>, want: string | null,
    signal?: AbortSignal, budgetMs = REGEX_SEARCH_BUDGET_MS, maxLine = 2000) {
    super({ mode: "symbols", patterns: patterns.map(p => ({ kind: p.label, source: p.re.source, flags: p.re.flags })), want, maxLine }, signal, budgetMs);
  }
}
