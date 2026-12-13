import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { atomicWriteFile } from "@ar/store-integrity";

const REQUEST_ID = /^([0-9]{13})\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FROM_ID = /^[A-Za-z0-9-]{8,64}$/;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_ROWS = 8192;
const MAX_BYTES = 2 * 1024 * 1024;
type Row = { fingerprint: string; status: "unknown" | "accepted" };
type Document = { version: 1; floor: number; rows: Record<string, Row> };

export function legacyRequestTime(id: unknown): number | undefined {
  if (typeof id !== "string") return;
  const match = REQUEST_ID.exec(id);
  if (match) return Number(match[1]);
}

const empty = (): Document => ({ version: 1, floor: 0, rows: {} });

/** One Web host owns its data directory. Reserve before dispatch; a crash in
 * the acknowledgement gap leaves an unknown tombstone, never authority to
 * resend. Rollback/expiry can never reopen a previously pruned ID. */
export class LegacySendReceipts {
  private tail: Promise<unknown> = Promise.resolve();
  private memory = empty();
  constructor(private readonly path?: string, private readonly now = Date.now) {}

  private serial<T>(fn: (doc: Document) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => fn(await this.load()));
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async reserve(from: string, requestId: string, text: string) {
    return this.serial(async doc => {
      const key = from + ":" + requestId;
      const fingerprint = createHash("sha256").update(text).digest("hex");
      const prior = doc.rows[key];
      if (prior) return prior.fingerprint === fingerprint ? prior.status : "conflict";
      const now = this.now();
      const ts = legacyRequestTime(requestId)!;
      const floor = Math.max(doc.floor, now - RETENTION_MS);
      if (ts <= floor || ts > now + FUTURE_SKEW_MS) return "expired";
      for (const id of Object.keys(doc.rows)) {
        if (legacyRequestTime(id.split(":")[1])! <= floor) delete doc.rows[id];
      }
      if (Object.keys(doc.rows).length >= MAX_ROWS) return "full";
      doc.floor = floor;
      doc.rows[key] = { fingerprint, status: "unknown" };
      await this.save(doc);
      return "reserved";
    });
  }

  async accept(from: string, requestId: string): Promise<void> {
    await this.serial(async doc => {
      const row = doc.rows[from + ":" + requestId];
      if (!row) throw new Error("Legacy send reservation disappeared before acknowledgement");
      row.status = "accepted";
      await this.save(doc);
    });
  }

  status(from: string, requestId: string): Promise<Row["status"]> {
    return this.serial(async doc => doc.rows[from + ":" + requestId]?.status ?? "unknown");
  }

  private async load(): Promise<Document> {
    if (!this.path) return structuredClone(this.memory);
    try {
      const info = await lstat(this.path);
      if (!info.isFile() || info.size > MAX_BYTES) throw new Error("Legacy receipt ledger is not a bounded regular file");
      const file = await open(this.path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("Invalid legacy receipt ledger");
        const bytes = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== stat.size) throw new Error("Legacy receipt ledger changed during read");
        const doc = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as Document;
        if (!doc || doc.version !== 1 || !Number.isSafeInteger(doc.floor) || doc.floor < 0 ||
          !doc.rows || typeof doc.rows !== "object" || Array.isArray(doc.rows)) throw new Error("Invalid legacy receipt ledger");
        const rows = Object.entries(doc.rows);
        if (rows.length > MAX_ROWS || rows.some(([key, row]) => {
          const [from, id, trailing] = key.split(":");
          return !from || !FROM_ID.test(from) || legacyRequestTime(id) === undefined || trailing !== undefined ||
            !row || typeof row.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(row.fingerprint) ||
            (row.status !== "unknown" && row.status !== "accepted");
        })) throw new Error("Invalid legacy receipt rows");
        return doc;
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw error;
    }
  }

  private async save(doc: Document): Promise<void> {
    if (!this.path) { this.memory = doc; return; }
    const encoded = JSON.stringify(doc);
    if (Buffer.byteLength(encoded) > MAX_BYTES) throw new Error("Legacy receipt ledger is full");
    await atomicWriteFile(this.path, encoded);
  }
}
