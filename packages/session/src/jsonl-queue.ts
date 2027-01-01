import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isNodeErrorCode } from "@ar/contracts";
import { atomicWriteFile, withLock } from "@ar/store-integrity";

interface Snapshot<T> {
  raw: Buffer;
  rows: Map<string, T>;
  indices: Map<string, number>;
  lines: Buffer[];
}

/** Each mutation replaces one record under the same process-local lock as
 * selection. Refresh from disk even when another instance owns the last write.
 * Keep opaque rows (including newer schemas and undecodable bytes) verbatim. */
export class JSONLQueue<T extends { id: string }> {
  readonly file: string;
  private cache?: Snapshot<T>;

  constructor(file: string, private readonly key: "prompt" | "ask",
    private readonly valid: (row: T) => boolean) {
    this.file = resolve(file);
  }

  read<R>(select: (rows: ReadonlyMap<string, T>) => R): Promise<R> {
    return withLock(this.file, async () => {
      const snapshot = await this.load(true);
      return structuredClone(select(snapshot.rows));
    });
  }

  /** change must return a new value, or undefined for a no-op. */
  update(change: (rows: ReadonlyMap<string, T>) => T | undefined): Promise<T | undefined> {
    return withLock(this.file, async () => {
      const snapshot = await this.load(false);
      const next = change(snapshot.rows);
      if (next === undefined) return;
      const line = Buffer.from(JSON.stringify({ schemaVersion: 1, [this.key]: next }) + "\n");
      const lines = snapshot.lines.slice();
      const index = snapshot.indices.get(next.id) ?? lines.length;
      if (index === lines.length && snapshot.raw.length > 0 && snapshot.raw.at(-1) !== 10) {
        lines[index - 1] = Buffer.concat([lines[index - 1]!, Buffer.from("\n")]);
      }
      lines[index] = line;
      const raw = Buffer.concat(lines);
      await atomicWriteFile(this.file, raw);
      snapshot.rows.set(next.id, next);
      snapshot.indices.set(next.id, index);
      this.cache = { ...snapshot, lines, raw };
      return structuredClone(next);
    });
  }

  private async load(readOnly: boolean): Promise<Snapshot<T>> {
    let raw: Buffer;
    try {
      raw = await readFile(this.file);
    } catch (error) {
      // Preserve the last committed question view while the target is blocked.
      // Never use the fallback to write, or to mask a failed initial read.
      if (readOnly && this.key === "ask" && this.cache && isNodeErrorCode(error, "EISDIR")) return this.cache;
      if (!isNodeErrorCode(error, "ENOENT")) throw error;
      raw = Buffer.alloc(0);
    }
    if (this.cache?.raw.equals(raw)) return this.cache;
    const rows = new Map<string, T>(), indices = new Map<string, number>();
    const lines: Buffer[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (let start = 0; start < raw.length;) {
      const lf = raw.indexOf(10, start);
      const end = lf === -1 ? raw.length : lf + 1;
      const line = raw.subarray(start, end);
      start = end;
      lines.push(line);
      try {
        const text = decoder.decode(line).trim();
        if (!text) continue;
        const record = JSON.parse(text);
        if (record?.schemaVersion !== 1) continue;
        const row = record[this.key];
        if (typeof row?.id !== "string" || !row.id || !this.valid(row)) throw new Error("invalid row");
        rows.set(row.id, row);
        indices.set(row.id, lines.length - 1);
      } catch {
        const store = this.key === "ask" ? "ask-user-store" : "inbox";
        process.stderr.write(`[degraded] ${store}.corrupt-line: ${lines.length}\n`);
      }
    }
    this.cache = { raw, rows, indices, lines };
    return this.cache;
  }
}
