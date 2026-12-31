import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendDurable, parseJsonl, verifyJsonlFile, withLock } from "./index.js";

const fault = vi.hoisted(() => ({ file: "", max: Infinity }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, async open(...args: Parameters<typeof fs.open>) {
    const handle = await fs.open(...args);
    if (args[0] === fault.file && String(args[1]).startsWith("a")) {
      const write = handle.write.bind(handle);
      vi.spyOn(handle, "write").mockImplementation((async (data: string | Buffer, offset = 0, length?: number) => {
        const bytes = typeof data === "string" ? Buffer.from(data) : data;
        const size = Math.min(fault.max, length ?? bytes.length - offset);
        return write(bytes, offset, size);
      }) as typeof handle.write);
    }
    return handle;
  } };
});

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "durable-journal-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  fault.file = ""; fault.max = Infinity;
  await rm(root, { recursive: true, force: true, maxRetries: 8 });
});

describe("durable journal boundaries", () => {
  it.each([1, 5])("retries a short append of %i bytes without splitting or repeating Unicode", async max => {
    const line = JSON.stringify({ value: "你好 🧪" }) + "\n";
    fault.file = join(root, "messages.jsonl"); fault.max = max;
    await appendDurable(fault.file, line);
    expect(await readFile(fault.file, "utf8")).toBe(line);
  });
  it("does not acknowledge an append that wrote zero bytes", async () => {
    fault.file = join(root, "events.jsonl"); fault.max = 0;
    await expect(appendDurable(fault.file, '{"seq":0}\n')).rejects.toThrow();
  });
  it("rejects an invalid byte inside a JSON string while verifying", async () => {
    const file = join(root, "events.jsonl");
    await writeFile(file, Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
    await expect(verifyJsonlFile(file)).rejects.toThrow(/UTF-8/);
  });
  it("excludes arrays from JSONL object records in strict and tolerant mode", () => {
    const raw = '{}\n[]\n{}';
    expect(() => parseJsonl(raw)).toThrow(/line 2/);
    expect(parseJsonl(raw, { tolerant: true })).toEqual([{}, {}]);
  });
  it("does not retire a lock while another writer is queued after a rejected write", async () => {
    const order: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withLock("journal", async () => { throw new Error("failed"); });
    const second = withLock("journal", async () => { order.push(1); await gate; order.push(2); });
    await expect(first).rejects.toThrow("failed");
    const third = withLock("journal", async () => { order.push(3); });
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await Promise.all([second, third]);
    expect(order).toEqual([1, 2, 3]);
  });
});
