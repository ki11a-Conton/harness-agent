import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { expect, it, vi } from "vitest";
import { LegacySendReceipts } from "./legacy-send-receipts.js";

const from = "legacy-test";
const id = (time: number) => String(time) + "." + randomUUID();

it("persists acceptance and uncertain reservations, without storing message text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-receipts-"));
  try {
    const file = join(dir, "receipts.json"), one = id(Date.now()), two = id(Date.now());
    let receipts = new LegacySendReceipts(file);
    expect(await receipts.reserve(from, one, "synthetic text")).toBe("reserved");
    await receipts.accept(from, one);
    expect(await receipts.reserve(from, two, "other text")).toBe("reserved");
    receipts = new LegacySendReceipts(file);
    expect(await receipts.status(from, one)).toBe("accepted");
    expect(await receipts.reserve(from, one, "synthetic text")).toBe("accepted");
    expect(await receipts.reserve(from, one, "different text")).toBe("conflict");
    expect(await receipts.reserve(from, two, "other text")).toBe("unknown");
    expect(await receipts.status("other-owner", one)).toBe("unknown");
    expect(await readFile(file, "utf8")).not.toMatch(/synthetic text|other text/);
    await writeFile(file, "broken receipt data");
    await expect(receipts.reserve(from, id(Date.now()), "must not admit")).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("cannot re-admit a pruned request after the clock rolls back", async () => {
  const original = Date.now();
  let now = original;
  const receipts = new LegacySendReceipts(undefined, () => now), stale = id(original);
  expect(await receipts.reserve(from, stale, "one")).toBe("reserved");
  now += 31 * 24 * 60 * 60 * 1000;
  expect(await receipts.reserve(from, id(now), "two")).toBe("reserved");
  expect(await receipts.status(from, stale)).toBe("unknown");
  now = original;
  expect(await receipts.reserve(from, stale, "one")).toBe("expired");
});

it("reads accepted receipts across short reads and refuses a premature EOF or extra bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-short-receipts-"));
  const file = join(dir, "receipts.json"), request = id(Date.now());
  let mode: "short" | "early" | "extra" = "short";
  try {
    const ledger = new LegacySendReceipts(file);
    await ledger.reserve(from, request, "message");
    await ledger.accept(from, request);
    const stored = await readFile(file);
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) !== file) return handle;
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation((async (buffer: Buffer, offset: number, length: number, position: number) => {
        if (mode === "early" && position >= 7) return { buffer, bytesRead: 0 };
        if (mode === "extra" && position === stored.length) {
          buffer[offset] = 32;
          return { buffer, bytesRead: 1 };
        }
        return read(buffer, offset, Math.min(length, 7), position);
      }) as typeof handle.read);
      return handle;
    });
    syncBuiltinESMExports();
    const restarted = new LegacySendReceipts(file);
    expect(await restarted.status(from, request)).toBe("accepted");
    expect(await restarted.reserve(from, request, "message")).toBe("accepted");
    for (mode of ["early", "extra"] as const) {
      await expect(restarted.reserve(from, id(Date.now()), "later")).rejects.toThrow(/changed/);
    }
    mode = "short";
    expect(await restarted.status(from, request)).toBe("accepted");
    expect(await readFile(file)).toEqual(stored);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
});
