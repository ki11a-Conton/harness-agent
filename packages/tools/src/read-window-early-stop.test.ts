import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { readFileTool } from "./tools/read-file.js";
import { readWindow } from "./read-window.js";

let cwd: string;
let orchestrator: ToolOrchestrator;

beforeEach(async () => {
  cwd = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ar-window-read-")));
  const registry = new ToolRegistry();
  registry.register(readFileTool);
  orchestrator = new ToolOrchestrator({ registry, workspaceRoot: cwd });
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await fs.rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
});

async function invoke(args: Record<string, unknown>, options: { signal?: AbortSignal; deny?: boolean } = {}) {
  syncBuiltinESMExports();
  const id = newToolCallId();
  const ctx: ToolExecutionContext = {
    cwd, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(),
    signal: options.signal ?? new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: options.deny ? "deny" : "allow" }] },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { maxOutputBytes: 65536 } },
  };
  return orchestrator.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
    call: { id, name: "read_file", args: { path: "target.txt", ...args } } }, ctx);
}

function measureReads(onRead?: () => void | Promise<void>) {
  const open = fs.open.bind(fs);
  const handles: Awaited<ReturnType<typeof fs.open>>[] = [];
  let bytes = 0;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    handles.push(handle);
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation((async (buffer: Buffer, offset: number, length: number, position: number | null) => {
      const result = await read(buffer, offset, length, position);
      bytes += result.bytesRead;
      await onRead?.();
      return result;
    }) as typeof handle.read);
    return handle;
  });
  return { handles, bytes: () => bytes };
}

it("reads one native block for a four-line window and preserves full-file reads when requested", async () => {
  const head = "ignore\r\nsource😀\r\n\r\nthird\r\nfourth\r\n";
  const file = head + "untouched trailer\n".repeat(500_000);
  const bytes = Buffer.byteLength(file);
  await fs.writeFile(join(cwd, "target.txt"), file);
  const meter = measureReads();
  const range = { offset: 2, limit: 4 };
  const baseline = await invoke(range);
  expect(baseline.output).toMatchObject({ content: "source😀\r\n\r\nthird\r\nfourth", startLine: 2,
    endLine: 5, nextOffset: 6, totalLines: 500005, truncated: true, bytes });
  const baselineBytes = meter.bytes();
  expect(baselineBytes).toBe(bytes);
  const window = await invoke({ ...range, scan: "window" });
  const windowBytes = meter.bytes() - baselineBytes;
  expect(windowBytes).toBeLessThanOrEqual(65536);
  expect(window.output).toMatchObject({ content: "source😀\r\n\r\nthird\r\nfourth", startLine: 2,
    endLine: 5, nextOffset: 6, scanComplete: false, scannedBytes: windowBytes, truncatedBy: "lines" });
  expect(window.output).not.toHaveProperty("totalLines");
  expect(window.output).not.toHaveProperty("sha256");
  expect(window.output).not.toHaveProperty("bytes");
  const versioned = await invoke({ ...range, versioned: true });
  expect(versioned.output).toMatchObject({ totalLines: 500005, bytes, sha256: createHash("sha256").update(file).digest("hex") });
  expect(meter.bytes() - baselineBytes - windowBytes).toBe(bytes);
  expect(meter.handles).toHaveLength(3);
  expect(meter.handles.every(handle => handle.fd === -1)).toBe(true);
  console.log(JSON.stringify({ baselineBytes, windowBytes, versionedBytes: bytes, sameWindow: true }));
});

it.each([
  ["empty file", "", 1, 1, "", 0],
  ["blank line", "\n", 1, 1, "", 1],
  ["terminal newline", "one\n", 1, 1, "one", 1],
  ["unterminated last line", "first\n最后😀", 2, 1, "最后😀", 2],
  ["newline at native chunk edge", "a".repeat(65535) + "\n", 1, 1, "a".repeat(65535), 1],
  ["UTF-8 across reads", "a".repeat(65535) + "😀", 1, 1, "a".repeat(65535) + "😀", 1],
] as const)("keeps exact EOF semantics for %s", async (_name, file, offset, limit, content, totalLines) => {
  await fs.writeFile(join(cwd, "target.txt"), file);
  const result = await invoke({ scan: "window", offset, limit, maxBytes: 80000 });
  expect(result.output).toMatchObject({ content, totalLines, truncated: false, scanComplete: true, bytes: Buffer.byteLength(file) });
  expect(result.output).not.toHaveProperty("nextOffset");
});

it("proves continuation at a chunk boundary without returning a partial line", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "a".repeat(65535) + "\n\nend");
  const result = await invoke({ scan: "window", limit: 1, maxBytes: 65535 });
  expect(result.output).toMatchObject({ content: "a".repeat(65535), endLine: 1, nextOffset: 2,
    scanComplete: false, scannedBytes: 65540, truncated: true, truncatedBy: "lines" });
  const next = await invoke({ scan: "window", offset: 2, limit: 2 });
  expect(next.output).toMatchObject({ content: "\nend", totalLines: 3, scanComplete: true, truncated: false });
});

const splitLine = "a".repeat(65535);
it.each([
  { name: "CR and LF in separate reads at the byte cap", file: splitLine + "\r\nlater", limit: 1, maxBytes: 65535, content: splitLine, lines: 1 },
  { name: "CR at EOF is content", file: "x\r", limit: 1, maxBytes: 2, content: "x\r", lines: 1 },
  { name: "CR at EOF exceeds the byte cap", file: "x\r", limit: 1, maxBytes: 1, content: "", lines: 0 },
  { name: "literal CR immediately before CRLF", file: "x\r\r\n", limit: 1, maxBytes: 2, content: "x\r", lines: 1 },
  { name: "mixed separators and a blank CRLF line", file: "x\r\ny\n\r\nz", limit: 3, maxBytes: 5, content: "x\r\ny\n", lines: 3 },
  { name: "separator does not fit before a blank line", file: "x\r\n\r\n", limit: 2, maxBytes: 2, content: "x", lines: 1 },
  { name: "Unicode at the byte cap", file: "中🙂\r\n", limit: 1, maxBytes: 7, content: "中🙂", lines: 1 },
])("preserves the page boundary for $name", async ({ file, limit, maxBytes, content, lines }) => {
  await fs.writeFile(join(cwd, "target.txt"), file);
  const expected = { content, startLine: 1, endLine: lines };
  expect(readWindow(file, 1, limit, maxBytes)).toMatchObject(expected);
  const versioned = await invoke({ versioned: true, limit, maxBytes });
  expect(versioned.output).toMatchObject({ ...expected, sha256: createHash("sha256").update(file).digest("hex") });
  expect((await invoke({ scan: "window", limit, maxBytes })).output).toMatchObject(expected);
});

it("stops after proving first-line overflow without walking a giant line", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "a".repeat(2 * 1024 * 1024));
  const meter = measureReads();
  const result = await invoke({ scan: "window", maxBytes: 10 });
  expect(result.output).toMatchObject({ firstLineExceedsLimit: true, content: "", scanComplete: false, truncatedBy: "bytes" });
  expect(result.output).not.toHaveProperty("nextOffset");
  expect(result.output).not.toHaveProperty("totalLines");
  expect(meter.bytes()).toBeLessThanOrEqual(65536);
});

it("returns a continuation when only a subsequent selected line exceeds the byte budget", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "ok\r\n" + "中".repeat(30000));
  const result = await invoke({ scan: "window", limit: 2, maxBytes: 12 });
  expect(result.output).toMatchObject({ content: "ok", endLine: 1, nextOffset: 2, scanComplete: false,
    truncated: true, truncatedBy: "bytes" });
  expect(result.output).not.toHaveProperty("firstLineExceedsLimit");
});

it("rejects window plus versioned mode before opening and keeps permission denial authoritative", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "first\nsecond");
  const meter = measureReads();
  const result = await invoke({ scan: "window", versioned: true });
  expect(result).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR", message: expect.stringContaining("versioned") } });
  expect((await invoke({ scan: "window" }, { deny: true })).status).toBe("denied");
  expect(meter.handles).toHaveLength(0);
});

it("cancels after an actual window read and closes the owned file without returning a page", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "first\nsecond\n");
  const owner = new AbortController();
  const meter = measureReads(() => owner.abort());
  const result = await invoke({ scan: "window", limit: 1 }, { signal: owner.signal });
  expect(result).toMatchObject({ status: "cancelled" });
  expect(result.output).toBeUndefined();
  expect(meter.handles).toHaveLength(1);
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("exposes a bounded prefix for an oversized first line without scanning its tail in window mode", async () => {
  const prefix = "X".repeat(1022);
  const line = prefix + "🙂" + "x".repeat(2 * 1024 * 1024);
  const file = "small\r\n" + line + "\r\nend";
  await fs.writeFile(join(cwd, "target.txt"), file);
  const args = { offset: 2, limit: 1, maxBytes: 4096 };
  const meter = measureReads();
  const window = await invoke({ ...args, scan: "window" });
  expect(window.output).toMatchObject({ content: "", endLine: 1, firstLineExceedsLimit: true,
    firstLinePreview: { text: prefix }, scanComplete: false });
  expect(window.output).not.toHaveProperty("firstLinePreview.rawLineBytes");
  expect(window.output).not.toHaveProperty("nextOffset");
  expect(meter.bytes()).toBeLessThanOrEqual(65536);
  const versioned = await invoke({ ...args, versioned: true });
  const preview = { text: prefix, rawLineBytes: Buffer.byteLength(line) };
  expect(versioned.output).toMatchObject({ content: "", firstLinePreview: preview, totalLines: 3,
    sha256: createHash("sha256").update(file).digest("hex") });
  expect(versioned.output).toHaveProperty("hint", expect.not.stringContaining("increase maxBytes"));
  expect(readWindow(file, 2, 1, 4096).firstLinePreview).toEqual(preview);
});

it.each([
  { line: "甲🙂z", cap: 3, prefix: "甲" },
  { line: "🙂end", cap: 2, prefix: "" },
  { line: "hi\r", cap: 2, prefix: "hi" },
  { line: "\ufefftag", cap: 4, prefix: "\ufefft" },
])("bounds the diagnostic prefix at whole characters for $line", async ({ line, cap, prefix }) => {
  const file = line + "\r\n";
  await fs.writeFile(join(cwd, "target.txt"), file);
  const expected = { text: prefix, rawLineBytes: Buffer.byteLength(line) };
  expect(readWindow(file, 1, 1, cap).firstLinePreview).toEqual(expected);
  expect((await invoke({ limit: 1, maxBytes: cap, scan: "window" })).output).toMatchObject({
    content: "", firstLinePreview: expected,
  });
});

it("counts invalid UTF-8 source bytes separately from the decoded preview budget", async () => {
  await fs.writeFile(join(cwd, "target.txt"), Buffer.from([97, 0xff, 98, 13, 10]));
  const result = await invoke({ versioned: true, limit: 1, maxBytes: 3 });
  expect(result.output).toMatchObject({ content: "", firstLinePreview: { text: "a", rawLineBytes: 3 } });
});

it("omits a preview when the page returned a whole line", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "ok\r\n" + "long".repeat(100));
  const result = await invoke({ versioned: true, limit: 2, maxBytes: 8 });
  expect(result.output).toMatchObject({ content: "ok", nextOffset: 2 });
  expect(result.output).not.toHaveProperty("firstLinePreview");
});

it("reads distant and overlapping ranges from one descriptor, in source order with a shared digest", async () => {
  const middle = "unrequested\n".repeat(24000);
  const file = "intro\r\nfirst😀\r\n\r\nthird\n" + middle + "last\r";
  await fs.writeFile(join(cwd, "target.txt"), file);
  const meter = measureReads();
  const result = await invoke({ versioned: true, ranges: [
    { startLine: 24005, endLine: 24005 }, { startLine: 3, endLine: 4 }, { startLine: 2, endLine: 3 },
  ] });
  expect(result.output).toEqual({ path: join(cwd, "target.txt"), bytes: Buffer.byteLength(file),
    sha256: createHash("sha256").update(file).digest("hex"), ranges: [
      { startLine: 2, endLine: 4, content: "first😀\r\n\r\nthird" },
      { startLine: 24005, endLine: 24005, content: "last\r" },
    ] });
  expect(meter.handles).toHaveLength(1);
  expect(meter.handles[0]?.fd).toBe(-1);
  expect(meter.bytes()).toBe(Buffer.byteLength(file));
});

it("stops an unversioned range read after its last line and preserves CRLF split between chunks", async () => {
  const file = "x".repeat(65531) + "\nabc\r\n\nend\n" + "unrelated\n".repeat(50000);
  await fs.writeFile(join(cwd, "target.txt"), file);
  const meter = measureReads();
  const result = await invoke({ ranges: [{ startLine: 2, endLine: 2 }, { startLine: 3, endLine: 4 }], maxBytes: 7 });
  expect(result.output).toEqual({ path: join(cwd, "target.txt"), ranges: [
    { startLine: 2, endLine: 2, content: "abc" }, { startLine: 3, endLine: 4, content: "\nend" },
  ] });
  expect(meter.bytes()).toBe(2 * 65536);
});

it("charges one decoded byte budget across excerpts, including invalid UTF-8 and blank lines", async () => {
  await fs.writeFile(join(cwd, "target.txt"), Buffer.from([65, 10, 10, 0xff, 13, 10]));
  const ranges = [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }];
  const exact = await invoke({ ranges, maxBytes: 4 });
  expect(exact.output).toMatchObject({ ranges: [{ content: "A" }, { content: "�" }] });
  const over = await invoke({ ranges, maxBytes: 3, versioned: true });
  expect(over.status).toBe("failed");
  expect(over.error?.message).toContain("maxBytes");
  expect(over.output).toBeUndefined();
  expect((await invoke({ maxBytes: 1, ranges: [{ startLine: 1, endLine: 1 }, { startLine: 2, endLine: 2 }] })).output)
    .toMatchObject({ ranges: [{ content: "A" }, { content: "" }] });
});

it.each([["", 1], ["first\n", 2], ["first\nsecond", 3]] as const)("reports a requested range beyond EOF", async (file, endLine) => {
  await fs.writeFile(join(cwd, "target.txt"), file);
  const res = await invoke({ versioned: true, ranges: [{ startLine: 1, endLine }] });
  expect(res.status).toBe("failed");
  expect(res.error?.message).toContain("beyond end of file");
  expect(res.output).toBeUndefined();
});

it("rejects invalid or mixed range requests and respects read permissions before opening a file", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "one\n");
  const meter = measureReads();
  const ranges = [{ startLine: 1, endLine: 1 }];
  for (const args of [{ ranges: [] }, { ranges: Array(17).fill(ranges[0]) }, { ranges: [{ startLine: 2, endLine: 1 }] },
    { ranges: [{ startLine: 0, endLine: 1 }] }, { ranges, offset: 1 }, { ranges, limit: 2 }, { ranges, scan: "window" }]) {
    expect((await invoke(args)).status).toBe("failed");
  }
  expect((await invoke({ ranges }, { deny: true })).status).toBe("denied");
  expect(meter.handles).toHaveLength(0);
});

it("cancels a versioned range scan and closes the file without publishing partial content", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "one\n" + "unrelated\n".repeat(20000));
  const controller = new AbortController();
  const meter = measureReads(() => controller.abort());
  const res = await invoke({ versioned: true, ranges: [{ startLine: 1, endLine: 1 }] }, { signal: controller.signal });
  expect(res.status).toBe("cancelled");
  expect(res.output).toBeUndefined();
  expect(meter.handles).toHaveLength(1);
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("withholds the digest if another writer changes the file during a versioned range read", async () => {
  const path = join(cwd, "target.txt");
  await fs.writeFile(path, "first\n" + "tail\n".repeat(20000));
  let changed = false;
  const meter = measureReads(async () => {
    if (changed) return;
    changed = true;
    await fs.appendFile(path, "one more line\n");
  });
  const result = await invoke({ ranges: [{ startLine: 1, endLine: 1 }], versioned: true });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toContain("READ_FILE_CHANGED");
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

const firstRange = [{ startLine: 1, endLine: 1 }];

it.each([
  { mode: "full", args: {} },
  { mode: "versioned full", args: { versioned: true } },
  { mode: "page", args: { limit: 1 } },
  { mode: "versioned page", args: { versioned: true, limit: 1 } },
  { mode: "window", args: { scan: "window", limit: 1 } },
  { mode: "ranges", args: { ranges: firstRange } },
  { mode: "versioned ranges", args: { versioned: true, ranges: firstRange } },
  { mode: "versioned anchor", args: { versioned: true, anchor: "old" } },
])("discards a $mode read across a same-size overwrite and allows a fresh read", async ({ args }) => {
  const path = join(cwd, "target.txt");
  const before = "old\n" + "a".repeat(90000);
  const after = "new\n" + "b".repeat(90000);
  await fs.writeFile(path, before);
  // Distinct even on a filesystem with coarse timestamp resolution.
  await fs.utimes(path, 1000000000, 1000000000);
  let changed = false;
  const meter = measureReads(async () => {
    if (changed) return;
    changed = true;
    await fs.writeFile(path, after);
  });
  const result = await invoke(args);
  expect(changed).toBe(true);
  expect(result.status).toBe("failed");
  expect(result.error?.message).toContain("READ_FILE_CHANGED");
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
  const retry = await invoke({ versioned: true, limit: 1 });
  expect(retry.output).toMatchObject({ content: "new", sha256: createHash("sha256").update(after).digest("hex") });
});

it.skipIf(process.platform === "win32")("rejects a stale range digest when a parent directory is replaced", async () => {
  const src = join(cwd, "src");
  const next = join(cwd, "next");
  await fs.mkdir(src);
  await fs.mkdir(next);
  await fs.writeFile(join(src, "target.txt"), "old\n");
  await fs.writeFile(join(next, "target.txt"), "new\n");
  let swapped = false;
  const meter = measureReads(async () => {
    if (swapped) return;
    // Moving only the parent leaves the opened file's identity and times intact.
    await fs.rename(src, join(cwd, "old-src"));
    await fs.rename(next, src);
    swapped = true;
  });
  const result = await invoke({ path: "src/target.txt", ranges: firstRange, versioned: true });
  expect(swapped).toBe(true);
  expect(result.status).toBe("failed");
  expect(result.error?.message).toContain("READ_FILE_CHANGED");
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("reports a removed path as a changed read without a spelling hint", async () => {
  const path = join(cwd, "target.txt");
  await fs.writeFile(path, "old\nnext\n");
  const meter = measureReads(() => fs.unlink(path));
  const result = await invoke({ scan: "window", limit: 1 });
  expect(result.error?.message).toContain("READ_FILE_CHANGED");
  expect(result.error?.message).not.toContain("search_files");
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it.each([
  { mode: "page", args: { limit: 1 } },
  { mode: "versioned page", args: { versioned: true, limit: 1 } },
  { mode: "versioned ranges", args: { ranges: firstRange, versioned: true } },
  { mode: "versioned anchor", args: { anchor: "old", versioned: true } },
])("does not keep following appends during a $mode scan", async ({ args }) => {
  const path = join(cwd, "target.txt");
  const block = "a\n".repeat(32768);
  await fs.writeFile(path, block);
  let appends = 0;
  const meter = measureReads(async () => {
    if (appends++ < 8) await fs.appendFile(path, block);
  });
  const result = await invoke(args);
  expect(meter.bytes()).toBeLessThanOrEqual(block.length + 1);
  expect(result.error?.message).toContain("READ_FILE_CHANGED");
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it.each([
  { mode: "full", args: { versioned: true } },
  { mode: "window", args: { scan: "window", offset: 40000 } },
  { mode: "ranges", args: { ranges: [{ startLine: 40000, endLine: 40000 }] } },
  { mode: "versioned anchor", args: { versioned: true, anchor: "a" } },
])("distinguishes truncation during a $mode read from a stable EOF", async ({ args }) => {
  const path = join(cwd, "target.txt");
  await fs.writeFile(path, "a\n".repeat(40000));
  const meter = measureReads(() => fs.truncate(path, 0));
  const result = await invoke(args);
  expect(result.error?.message).toContain("READ_FILE_CHANGED");
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("honors cancellation while rechecking the path and closes the descriptor", async () => {
  const path = join(cwd, "target.txt");
  await fs.writeFile(path, "first\nsecond\n");
  const owner = new AbortController();
  let read = false;
  const meter = measureReads(() => { read = true; });
  const stat = fs.stat.bind(fs);
  vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
    const result = await stat(...args);
    if (read && args[0] === path) owner.abort();
    return result;
  }) as typeof fs.stat);
  const result = await invoke({ limit: 1 }, { signal: owner.signal });
  expect(owner.signal.aborted).toBe(true);
  expect(result.status).toBe("cancelled");
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("reads one exact block with neighboring lines and the raw version, preserving BOM, whitespace and mixed EOLs", async () => {
  const file = "\ufeffhead\r\nx\n\tline🙂\r\n汉字\nnext\r\nunrelated";
  await fs.writeFile(join(cwd, "target.txt"), file);
  const meter = measureReads();
  const result = await invoke({ versioned: true, anchor: "\tline🙂\n汉字" });
  expect(result.status).toBe("success");
  expect(result.output).toEqual({
    path: join(cwd, "target.txt"), bytes: Buffer.byteLength(file), sha256: createHash("sha256").update(file).digest("hex"),
    anchorStartLine: 3, anchorEndLine: 4, startLine: 2, endLine: 5, content: "x\n\tline🙂\r\n汉字\nnext",
  });
  expect(meter.bytes()).toBe(Buffer.byteLength(file));
  expect(meter.handles).toHaveLength(1);
  expect(meter.handles[0]?.fd).toBe(-1);
  const first = await invoke({ versioned: true, anchor: "head\r\n" });
  expect(first.output).toMatchObject({ anchorStartLine: 1, anchorEndLine: 1, content: "\ufeffhead\r\nx" });
  const last = await invoke({ versioned: true, anchor: "unrelated" });
  expect(last.output).toMatchObject({ anchorStartLine: 6, endLine: 6, content: "next\r\nunrelated" });
});

it.each([
  ["duplicate", "value\nx\nvalue\n", "value", /ambiguous/i],
  ["overlapping", "x\nx\nx", "x\nx", /ambiguous/i],
  ["partial", "// value\n", "value", /not found/i],
  ["whitespace", " value \n", "value", /not found/i],
  ["missing final LF", "x\nvalue", "value\n", /not found/i],
  ["invalid UTF-8", Buffer.from([0xff, 10, 97]), "a", /utf-?8/i],
  ["binary", "value\n\0", "value", /binary/i],
  ["oversize", "value\n" + "a".repeat(256 * 1024), "value", /too_large/i],
  ["too many lines", "value\n" + "\n".repeat(8192), "value", /8192/],
] as const)("returns no excerpt or digest for %s", async (_name, content, anchor, why) => {
  await fs.writeFile(join(cwd, "target.txt"), content);
  const result = await invoke({ versioned: true, anchor });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(why);
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
});

it("never clips the anchor and drops oversize neighboring lines under the raw content budget", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "z".repeat(60000) + "\n🙂\r\n汉字\n" + "b".repeat(60000));
  const args = { versioned: true, anchor: "🙂\n汉字" };
  const exact = await invoke({ ...args, maxBytes: 12 });
  expect(exact.output).toMatchObject({ content: "🙂\r\n汉字", startLine: 2, endLine: 3 });
  const short = await invoke({ ...args, maxBytes: 11 });
  expect(short.status).toBe("failed");
  expect(short.error?.message).toContain("maxBytes");
  expect(short.output).toBeUndefined();
});

it("skips invalid anchor requests, denied reads, ignored directories and escapes without opening files", async () => {
  await fs.writeFile(join(cwd, "target.txt"), "value\n");
  await fs.mkdir(join(cwd, "node_modules"));
  await fs.writeFile(join(cwd, "node_modules", "x"), "value\n");
  const meter = measureReads();
  const args = { versioned: true, anchor: "value" };
  for (const extra of [{ versioned: false }, { offset: 1 }, { limit: 1 }, { scan: "window" }, { ranges: firstRange },
    { anchor: " ".repeat(3) }, { anchor: "v".repeat(4097) }, { anchor: "a\n".repeat(33) }]) {
    expect((await invoke({ ...args, ...extra })).error?.code).toBe("TOOL_SCHEMA_ERROR");
  }
  expect((await invoke(args, { deny: true })).status).toBe("denied");
  expect((await invoke({ ...args, path: "../escape" })).status).toBe("denied");
  expect((await invoke({ ...args, path: "node_modules/x" })).status).toBe("failed");
  expect(meter.handles).toHaveLength(0);
});

it.skipIf(process.platform === "win32")("refuses anchor and scopeLine reads through selected file and directory aliases", async () => {
  await fs.mkdir(join(cwd, "src"));
  const anchor = "function job() {}";
  await fs.writeFile(join(cwd, "src", "target.js"), anchor);
  await fs.symlink(join(cwd, "src"), join(cwd, "alias"));
  await fs.symlink(join(cwd, "src", "target.js"), join(cwd, "alias.js"));
  const meter = measureReads();
  for (const path of ["alias.js", "alias/target.js"]) {
    expect((await invoke({ path, anchor, versioned: true })).status).toBe("failed");
    expect((await invoke({ path, scopeLine: 1, versioned: true })).status).toBe("failed");
    expect((await invoke({ path, scopeSymbol: "job", versioned: true })).status).toBe("failed");
    expect((await invoke({ path, scopeSymbols: ["job", "other"], versioned: true })).status).toBe("failed");
  }
  expect(meter.handles).toHaveLength(0);
});

it("cancels during the anchor scan without returning an excerpt or version", async () => {
  const controller = new AbortController();
  await fs.writeFile(join(cwd, "target.txt"), "value\n" + "x".repeat(90000));
  const meter = measureReads(() => controller.abort());
  const read = await invoke({ anchor: "value", versioned: true }, { signal: controller.signal });
  expect(read.status).toBe("cancelled");
  expect(read.output).toBeUndefined();
  expect(read.evidence).toBeUndefined();
  expect(meter.bytes()).toBeLessThanOrEqual(65536);
  expect(meter.handles[0]?.fd).toBe(-1);
});

function candidateRanges(message?: string) {
  const match = /ranges=(\[.+?\])/u.exec(message ?? "");
  return match ? JSON.parse(match[1]!) as { startLine: number; endLine: number }[] : undefined;
}

it("offers a complete numeric reread only; the second read still needs permission and its own snapshot", async () => {
  const file = "\ufeffα\r\nβ\nsecret-one\nother\nsecret-two\r\nα\nβ";
  const path = join(cwd, "target.txt");
  await fs.writeFile(path, file);
  const meter = measureReads();
  const args = { versioned: true, anchor: "α\nβ" };
  const denied = await invoke(args, { deny: true });
  expect(denied.status).toBe("denied");
  expect(candidateRanges(denied.error?.message)).toBeUndefined();
  expect(meter.handles).toHaveLength(0);
  const result = await invoke(args);
  expect(result.status).toBe("failed");
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
  expect(result.error?.message).not.toMatch(/secret|α|β|[0-9a-f]{64}|target\.txt/u);
  const ranges = candidateRanges(result.error?.message);
  expect(ranges).toEqual([{ startLine: 1, endLine: 3 }, { startLine: 5, endLine: 7 }]);
  expect(meter.bytes()).toBe(Buffer.byteLength(file));
  expect((await invoke({ versioned: true, ranges }, { deny: true })).status).toBe("denied");
  expect(meter.handles).toHaveLength(1);
  const current = file.replace("secret-two", "revised");
  await fs.writeFile(path, current);
  const read = await invoke({ versioned: true, ranges });
  expect(read.output).toMatchObject({ sha256: createHash("sha256").update(current).digest("hex"),
    ranges: [{ content: "\ufeffα\r\nβ\nsecret-one" }, { content: "revised\r\nα\nβ" }] });
});

it("does not suggest a partial candidate set, overlapping anchors or a read beyond the byte budget", async () => {
  const locate = async (file: string, anchor: string, maxBytes?: number) => {
    await fs.writeFile(join(cwd, "target.txt"), file);
    const result = await invoke({ versioned: true, anchor, maxBytes });
    expect(result.status).toBe("failed");
    expect(result.error?.message).toMatch(/ambiguous/i);
    expect(result.output).toBeUndefined();
    return candidateRanges(result.error?.message);
  };
  expect(await locate("a\nx\nb\n-\n".repeat(8), "x")).toHaveLength(8);
  expect(await locate("a\nx\nb\n-\n".repeat(9), "x")).toBeUndefined();
  expect(await locate("x\nx\nx", "x\nx")).toBeUndefined();
  expect(await locate("x\r\n🙂\nx", "x", 9)).toEqual([{ startLine: 1, endLine: 3 }]);
  expect(await locate("x\r\n🙂\nx", "x", 8)).toBeUndefined();
  expect(await locate("x\n" + "a".repeat(8192) + "\nx", "x")).toBeUndefined();
});

it("checks file identity again before disclosing candidate positions", async () => {
  const path = join(cwd, "target.txt");
  await fs.writeFile(path, "old\n---\nold\n");
  await fs.utimes(path, 1000000000, 1000000000);
  const meter = measureReads(async () => { await fs.writeFile(path, "new\n---\nnew\n"); });
  const result = await invoke({ versioned: true, anchor: "old" });
  expect(result.error?.message).toContain("READ_FILE_CHANGED");
  expect(candidateRanges(result.error?.message)).toBeUndefined();
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("scopeLine finds the innermost method with its class and an exact same-read digest", async () => {
  const path = "rates.ts";
  const method = "  total(x: number) {\r\n    // 中文🙂\r\n    return x + 1;\r\n  }";
  const source = "\ufeffexport class Rates {\r\n  first() {}\r\n" + method + "\r\n  last() {}\r\n}\r\n";
  await fs.writeFile(join(cwd, path), source);
  const meter = measureReads();
  const read = await invoke({ path, scopeLine: 5, versioned: true, maxBytes: Buffer.byteLength(method) });
  expect(read.status).toBe("success");
  expect(read.output).toMatchObject({
    content: method, startLine: 3, endLine: 6, scopeLine: 5, truncated: false,
    scope: { name: "total", kind: "method_definition", startLine: 3, endLine: 6 },
    parents: [{ name: "Rates", startLine: 1, endLine: 8 }],
    sha256: createHash("sha256").update(source).digest("hex"), bytes: Buffer.byteLength(source),
  });
  expect(meter.bytes()).toBe(Buffer.byteLength(source));
  expect(meter.handles).toHaveLength(1);
  expect(meter.handles[0]?.fd).toBe(-1);
});

it.each([
  ["job.py", "class Job:\n    @cached\n    def run(self):\n        return 1\n\nother = 0", 2, 2, 4, "run"],
  ["lib.rs", "impl Job {\n  fn run(&self) {\n    ping();\n  }\n}", 3, 2, 4, "run"],
  ["job.go", "package job\nfunc (j Job) Run() int {\n  return 1\n}\n", 4, 2, 4, "Run"],
  ["view.tsx", "export const Run = () => (\n  <p>hello</p>\n);\nconst x = 9", 2, 1, 3, "Run"],
  ["job.cjs", "exports.run = function() {\n  return [1].map(n => n + 1);\n};\nexports.value = 0", 2, 1, 3, "run"],
  ["literal.js", "function make() {\n  return {\n    run: n => {\n      return n + 1;\n    },\n    other: () => 0,\n  };\n}", 4, 3, 5, "run"],
  ["checked.ts", "export const run = ((x: number) => {\n  return x + 1;\n}) satisfies Unary;\nconst y = 2;", 2, 1, 3, "run"],
  ["wrapped.ts", "const load = (/* doc */ function() {\n  return 1;\n}) as Fn;\nconst y = 2;", 2, 1, 3, "load"],
  ["wrapped.js", "function outer() {\n  const xs = [1].map((n => {\n    return n;\n  }));\n}", 3, 1, 5, "outer"],
  ["nested.js", "function outer() {\n  function inner() {\n\n    return 1;\n  }\n}", 3, 2, 5, "inner"],
] as const)("scopeLine handles %s declarations without adjacent source", async (path, source, scopeLine, startLine, endLine, name) => {
  await fs.writeFile(join(cwd, path), source);
  const result = await invoke({ path, scopeLine });
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ content: source.split("\n").slice(startLine - 1, endLine).join("\n"),
    scope: { name, startLine, endLine }, startLine, endLine, truncated: false });
  expect(result.output).not.toHaveProperty("sha256");
});

it("scopeLine preserves the selected line under a byte cap and lists both missing ranges", async () => {
  const path = "bounded.js", middle = "  return '我🙂';";
  await fs.writeFile(join(cwd, path), ["function f() {", "  // start", middle, "  // end", "}"].join("\n"));
  const maxBytes = Buffer.byteLength(middle);
  const result = await invoke({ path, scopeLine: 3, maxBytes });
  expect(result.output).toMatchObject({ content: middle, startLine: 3, endLine: 3, truncated: true,
    scope: { startLine: 1, endLine: 5 }, omittedRanges: [{ startLine: 1, endLine: 2 }, { startLine: 4, endLine: 5 }] });
  const short = await invoke({ path, scopeLine: 3, maxBytes: maxBytes - 1 });
  expect(short.status).toBe("failed");
  expect(short.error?.message).toContain("maxBytes");
  expect(short.output).toBeUndefined();
});

it.each([
  ["unknown.txt", "function f() {}", 1],
  ["broken.ts", "function f( {", 1],
  ["empty.js", "", 1],
  ["outside.js", "const x = 1;\nfunction f() {}", 1],
  ["both.ts", "function f() {} function g() {}", 1],
  ["past.py", "def f(): pass\n", 2],
  ["nul.js", "function f() { /*\0*/ }", 1],
  ["bad.js", Buffer.from([0xff, 10]), 1],
  ["huge.js", "function f() {}\n" + " ".repeat(256 * 1024), 1],
  ["long.js", "function f() {}" + "\n".repeat(8193), 1],
] as const)("scopeLine never guesses or silently returns all of %s", async (path, content, scopeLine) => {
  await fs.writeFile(join(cwd, path), content);
  const read = await invoke({ path, scopeLine, versioned: true });
  expect(read.status).toBe("failed");
  expect(read.output).toBeUndefined();
  expect(read.evidence).toBeUndefined();
});

it("scopeLine rejects invalid combinations and enforces policy before opening the file", async () => {
  const args = { path: "job.js", scopeLine: 1, versioned: true };
  await fs.writeFile(join(cwd, args.path), "function run() {}");
  await fs.mkdir(join(cwd, "node_modules"));
  await fs.writeFile(join(cwd, "node_modules/job.js"), "function run() {}");
  const meter = measureReads();
  for (const extra of [{ scopeLine: 0 }, { scopeLine: 1.5 }, { anchor: "function run() {}" },
    { offset: 1 }, { limit: 1 }, { scan: "window" }, { ranges: firstRange }]) {
    expect((await invoke({ ...args, ...extra })).error?.code).toBe("TOOL_SCHEMA_ERROR");
  }
  expect((await invoke(args, { deny: true })).status).toBe("denied");
  expect((await invoke({ ...args, path: "../job.js" })).status).toBe("denied");
  expect((await invoke({ ...args, path: "node_modules/job.js" })).status).toBe("failed");
  expect(meter.handles).toHaveLength(0);
});

it.each(["change", "cancel"])("scopeLine discards the snapshot on %s", async action => {
  const ctrl = new AbortController(), path = "job.js", file = join(cwd, path);
  await fs.writeFile(file, "function run() { return 1; }");
  let done = false;
  const meter = measureReads(async () => {
    if (done) return;
    done = true;
    if (action === "cancel") ctrl.abort();
    else { await fs.rename(file, join(cwd, "old.js")); await fs.writeFile(file, "function run() { return 2; }"); }
  });
  const read = await invoke({ path, scopeLine: 1, versioned: true }, { signal: ctrl.signal });
  expect(done).toBe(true);
  expect(read.status).toBe(action === "cancel" ? "cancelled" : "failed");
  expect(read.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("scopeLine clips at 2000 lines while keeping either endpoint or a central line", async () => {
  const path = "many.js";
  const source = "function many() {\r\n" + "  // detail\n".repeat(2010) + "}";
  await fs.writeFile(join(cwd, path), source);
  const rows = source.split("\n");
  for (const [scopeLine, startLine, endLine] of [[1, 1, 2000], [1007, 7, 2006], [2012, 13, 2012]] as const) {
    const result = await invoke({ path, scopeLine });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ scope: { startLine: 1, endLine: 2012 },
      startLine, endLine, truncated: true, content: rows.slice(startLine - 1, endLine).join("\n") });
  }
});

it("scopeLine includes only whole CRLF or LF neighbors that fit, without skipping a long line", async () => {
  const path = "fit.js";
  const content = "function f() {\r\n  // long line before the target\r\n  ping();\r\n  // 明\n}";
  await fs.writeFile(join(cwd, path), content);
  const expected = "  ping();\r\n  // 明";
  const maxBytes = Buffer.byteLength(expected);
  expect((await invoke({ path, scopeLine: 3, maxBytes })).output).toMatchObject({
    startLine: 3, endLine: 4, content: expected, truncated: true,
    omittedRanges: [{ startLine: 1, endLine: 2 }, { startLine: 5, endLine: 5 }],
  });
  expect((await invoke({ path, scopeLine: 3, maxBytes: maxBytes - 1 })).output)
    .toMatchObject({ startLine: 3, endLine: 3, content: "  ping();" });
});

it.each([
  ["job.py", "class Job:\n    @cached\n    def run(self):\n        return 1\n\nrun()", "Job.run", 2, 4, "run"],
  ["lib.rs", "impl Job {\n  fn run(&self) {\n    ping();\n  }\n}", "Job.run", 2, 4, "run"],
  ["job.go", "package job\nfunc (j Job) Run() int {\n  return 1\n}\n", "Run", 2, 4, "Run"],
  ["view.tsx", "export const Run = () => (\n  <p>hello</p>\n);\nconst x = Run()", "Run", 1, 3, "Run"],
  ["job.cjs", "exports.run = function() {\n  return [1].map(n => n + 1);\n};\nexports.run();", "run", 1, 3, "run"],
  ["nested.ts", "function outer() {\n  class Job {\n    #run() { return 1; }\n  }\n}", "Job.#run", 3, 3, "#run"],
  ["name.js", "// function 计算() {}\nconst msg = '计算';\nconst 计算 = (n => n * 2);\n计算();", "计算", 3, 3, "计算"],
] as const)("scopeSymbol resolves declarations in %s without including references", async (path, source, scopeSymbol, startLine, endLine, name) => {
  await fs.writeFile(join(cwd, path), source);
  const result = await invoke({ path, scopeSymbol });
  expect(result.status, result.error?.message).toBe("success");
  expect(result.output).toMatchObject({ scopeSymbol, startLine, endLine, scope: { name, startLine, endLine },
    content: source.split("\n").slice(startLine - 1, endLine).join("\n"), truncated: false });
  expect(result.output).not.toHaveProperty("sha256");
});

it("scopeSymbol rejects ambiguity and lets a qualified retry read one versioned CRLF method", async () => {
  const path = "rates.ts";
  const method = "  quote() {\r\n    return '🛒';\r\n  }";
  const source = ["class Express {", "  quote() { return 8; }", "}", "class Standard {", method, "}"].join("\r\n");
  await fs.writeFile(join(cwd, path), source);
  const ambiguous = await invoke({ path, scopeSymbol: "quote", versioned: true });
  expect(ambiguous.status).toBe("failed");
  expect(ambiguous.error?.message).toContain("[2,5]");
  expect(ambiguous.error?.message).not.toMatch(/return|Express|Standard|🛒/);
  expect(ambiguous.output).toBeUndefined();
  expect(ambiguous.evidence).toBeUndefined();
  const meter = measureReads();
  const args = { path, scopeSymbol: "Standard.quote", versioned: true };
  const result = await invoke(args);
  expect(result.output).toMatchObject({ content: method, scope: { name: "quote", startLine: 5, endLine: 7 },
    parents: [{ name: "Standard" }], bytes: Buffer.byteLength(source), sha256: createHash("sha256").update(source).digest("hex") });
  expect(meter.bytes()).toBe(Buffer.byteLength(source));
  expect(meter.handles).toHaveLength(1);
  expect(meter.handles[0]?.fd).toBe(-1);
  const first = method.slice(0, method.lastIndexOf("\r\n"));
  expect((await invoke({ ...args, maxBytes: Buffer.byteLength(first) })).output).toMatchObject({
    content: first, truncated: true, omittedRanges: [{ startLine: 7, endLine: 7 }],
  });
  expect((await invoke({ ...args, maxBytes: 1 })).status).toBe("failed");
});

it("scopeSymbol bounds ambiguity hints and keeps checking for duplicates across the file", async () => {
  const path = "duplicates.js";
  const block = (n: number) => "class C" + n + " {\n  run() { return " + n + "; }\n}";
  await fs.writeFile(join(cwd, path), Array.from({ length: 25 }, (_, i) => block(i)).join("\n"));
  const result = await invoke({ path, scopeSymbol: "run" });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toContain("[2,5,8,11,14,17,20,23]");
  expect(result.error?.message).toContain("more");
  expect((await invoke({ path, scopeSymbol: "C24.run" })).output).toMatchObject({ content: "  run() { return 24; }" });
});

it.each([
  ["none.js", "run(); // function run() {}"],
  ["broken.js", "function run() {\n  return 1;\n}\nconst ="],
  ["case.js", "function Run() {}"],
  ["wrong.ts", "class Other { run() {} }", "Target.run"],
  ["deep.ts", "class Target { work() { function run() {} } }", "Target.run"],
  ["unsupported.txt", "function run() {}"],
  ["nul.js", "function run() {} /*\0*/"],
  ["large.js", "function run() {}" + " ".repeat(256 * 1024)],
] as const)("scopeSymbol never falls back to reading all of %s", async (path, content, scopeSymbol: string = "run") => {
  await fs.writeFile(join(cwd, path), content);
  const result = await invoke({ path, scopeSymbol, versioned: true });
  expect(result.status).toBe("failed");
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
});

it("scopeSymbol refuses invalid selectors, mixed modes and unauthorized reads before opening", async () => {
  const args = { path: "job.js", scopeSymbol: "job" };
  await fs.writeFile(join(cwd, args.path), "function job() {}");
  await fs.mkdir(join(cwd, "node_modules"));
  await fs.writeFile(join(cwd, "node_modules/job.js"), "function job() {}");
  const meter = measureReads();
  for (const extra of [
    ...["", "run.", ".", "a..b", "a.b.c.d.e", "x".repeat(81), "a.b()", "a.*", " run", "../run"].map(scopeSymbol => ({ scopeSymbol })),
    { scopeLine: 1 }, { anchor: "function job() {}", versioned: true }, { ranges: firstRange }, { limit: 2 }, { offset: 1 }, { scan: "window" },
  ]) expect((await invoke({ ...args, ...extra })).error?.code).toBe("TOOL_SCHEMA_ERROR");
  expect((await invoke(args, { deny: true })).status).toBe("denied");
  expect((await invoke({ ...args, path: "../job.js" })).status).toBe("denied");
  expect((await invoke({ ...args, path: "node_modules/job.js" })).status).toBe("failed");
  expect(meter.handles).toHaveLength(0);
});

it.each(["change", "cancel", "ambiguous"])("scopeSymbol drops results on snapshot interruption (%s)", async action => {
  const ctrl = new AbortController(), path = "job.js", file = join(cwd, path);
  await fs.writeFile(file, "function run() {}\n" + (action === "ambiguous" ? "function run() {}" : ""));
  let done = false;
  const meter = measureReads(async () => {
    if (done) return;
    done = true;
    if (action === "cancel") ctrl.abort();
    else { await fs.rename(file, join(cwd, "old.js")); await fs.writeFile(file, "function run() { return 2; }"); }
  });
  const result = await invoke({ path, scopeSymbol: "run", versioned: true }, { signal: ctrl.signal });
  expect(done).toBe(true);
  expect(result.status).toBe(action === "cancel" ? "cancelled" : "failed");
  expect(result.error?.message ?? "").not.toContain("[1,2]");
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("scopeSymbol distinguishes literal owners and nested object properties from call sites", async () => {
  const path = "tools.ts";
  const source = [
    "export const read = {", "  execute() { return 1; }", "} satisfies Tool;",
    "const write = {", "  execute: () => 2,", "  nested: {", "    execute() { return 3; }", "  }", "};",
    "const values = [read.execute(), write.execute(), write.nested.execute()];",
  ].join("\n");
  await fs.writeFile(join(cwd, path), source);
  for (const [scopeSymbol, line] of [["read.execute", 2], ["write.execute", 5], ["write.nested.execute", 7]] as const) {
    const selected = await invoke({ path, scopeSymbol });
    expect(selected.output).toMatchObject({ scopeSymbol, startLine: line, endLine: line, content: source.split("\n")[line - 1] });
  }
  expect((await invoke({ path, scopeSymbol: "execute" })).error?.message).toContain("[2,5,7]");
  expect((await invoke({ path, scopeSymbol: "read.nested.execute" })).status).toBe("failed");
});

it("scopeSymbol keeps repeated member assignments ambiguous and respects anonymous object boundaries", async () => {
  const path = "service.js";
  await fs.writeFile(join(cwd, path), [
    "function build() {", "  function summary() { return 1; }", "  dispatch({ summary: () => 2 });",
    "  const api = { call() { return 3; } };", "  api.call = () => 4;", "  other.api.call = () => 5;", "}",
  ].join("\n"));
  expect((await invoke({ path, scopeSymbol: "summary" })).error?.message).toContain("[2,3]");
  expect((await invoke({ path, scopeSymbol: "build.summary" })).output).toMatchObject({ startLine: 2 });
  expect((await invoke({ path, scopeSymbol: "api.call" })).error?.message).toContain("[4,5,6]");
  expect((await invoke({ path, scopeSymbol: "build.api.call" })).error?.message).toContain("[4,5]");
  expect((await invoke({ path, scopeSymbol: "other.api.call" })).output).toMatchObject({ startLine: 6 });
});

it("scopeSymbols reads distant declarations with one open, one parse and one exact file version", async () => {
  const path = "rates.ts";
  const first = "  quote() {\r\n    return '价🙂';\r\n  }";
  const last = "export const finalFee = () => {\n  return 2;\n};";
  const source = ["class Standard {", first, "}", "class Other { quote() { return 10; } }",
    "// unrelated", last, "finalFee();"].join("\r\n");
  await fs.writeFile(join(cwd, path), source);
  const syntax = await import("./syntax-parser.js");
  const parse = vi.spyOn(syntax, "withSyntaxTree");
  const meter = measureReads();
  const maxBytes = Buffer.byteLength(first + last);
  const args = { path, scopeSymbols: ["finalFee", "Standard.quote"], maxBytes, versioned: true };
  const result = await invoke(args);
  expect(result.status, result.error?.message).toBe("success");
  expect(result.output).toMatchObject({
    scopes: [{ symbol: "finalFee", kind: "arrow_function", startLine: 8, endLine: 10 },
      { symbol: "Standard.quote", kind: "method_definition", startLine: 2, endLine: 4 }],
    ranges: [{ content: first, startLine: 2, endLine: 4 }, { content: last, startLine: 8, endLine: 10 }],
    sha256: createHash("sha256").update(source).digest("hex"), bytes: Buffer.byteLength(source),
  });
  expect(JSON.stringify(result.output)).not.toMatch(/unrelated|Other/);
  expect(meter.bytes()).toBe(Buffer.byteLength(source));
  expect(meter.handles).toHaveLength(1);
  expect(meter.handles[0]?.fd).toBe(-1);
  expect(parse).toHaveBeenCalledTimes(1);
  const short = await invoke({ ...args, maxBytes: maxBytes - 1 });
  expect(short.status).toBe("failed");
  expect(short.error?.message).toContain("maxBytes");
  expect(short.output).toBeUndefined();
  expect(short.evidence).toBeUndefined();
});

it("scopeSymbols counts overlapping declarations once against the byte budget", async () => {
  const path = "nest.py";
  const body = "class Carte:\n    @staticmethod\n    def price():\n        return '€'";
  await fs.writeFile(join(cwd, path), body + "\n\n# unrelated\n");
  const result = await invoke({ path, scopeSymbols: ["Carte.price", "Carte", "price"], maxBytes: Buffer.byteLength(body) });
  expect(result.status, result.error?.message).toBe("success");
  expect(result.output).toMatchObject({ scopes: [
    { symbol: "Carte.price", startLine: 2, endLine: 4 }, { symbol: "Carte", startLine: 1, endLine: 4 },
    { symbol: "price", startLine: 2, endLine: 4 }],
    ranges: [{ content: body, startLine: 1, endLine: 4 }],
  });
  expect(result.output).not.toHaveProperty("sha256");
});

it("scopeSymbols reports every unresolved index without leaking a partial result or stopping after an ambiguous name", async () => {
  const path = "group.js";
  const classes = Array.from({ length: 12 }, (_, i) => "class C" + i + " { run() { return 'private'; } }");
  await fs.writeFile(join(cwd, path), [...classes, "function ok() {}", "function again() {}", "function again() {}"].join("\n"));
  const result = await invoke({ path, scopeSymbols: ["run", "ok", "missing", "again"], versioned: true });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/scopeSymbols\[0\].*\[1,2,3,4,5,6,7,8\].*more/);
  expect(result.error?.message).toContain("scopeSymbols[2]");
  expect(result.error?.message).toMatch(/scopeSymbols\[3\].*\[14,15\]/);
  expect(result.error?.message).not.toMatch(/scopeSymbols\[1\]|private|function|missing/);
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
});

it("scopeSymbols enforces the combined whole-line cap after merging", async () => {
  const path = "long.js", args = { path, scopeSymbols: ["outer", "inner", "last"], maxBytes: 65536 };
  const source = (extra: number) => "function outer() {\n  function inner() {}\n" + "// x\n".repeat(1996 + extra)
    + "}\n// not selected\nfunction last() {}\n";
  await fs.writeFile(join(cwd, path), source(0));
  expect((await invoke(args)).status).toBe("success");
  await fs.writeFile(join(cwd, path), source(1));
  const result = await invoke(args);
  expect(result.error?.message).toContain("2000");
  expect(result.output).toBeUndefined();
});

it("scopeSymbols validates the entire request before opening the source", async () => {
  const path = "jobs.js", scopeSymbols = ["run", "walk"], args = { path, scopeSymbols };
  await fs.writeFile(join(cwd, path), "function run() {}\nfunction walk() {}\n");
  await fs.mkdir(join(cwd, "node_modules"));
  await fs.writeFile(join(cwd, "node_modules", path), "function run() {}\nfunction walk() {}\n");
  const meter = measureReads();
  for (const extra of [
    ...[[], ["run"], ["run", "run"], ["run", "a..b"], ["run", 23], ["walk", "*"], Array.from({ length: 9 }, (_, i) => "a" + i)].map(scopeSymbols => ({ scopeSymbols })),
    { scopeSymbol: "run" }, { scopeLine: 1 }, { offset: 1 }, { limit: 2 }, { ranges: firstRange },
    { anchor: "function run() {}", versioned: true }, { scan: "window" },
  ]) expect((await invoke({ ...args, ...extra })).error?.code).toBe("TOOL_SCHEMA_ERROR");
  expect((await invoke(args, { deny: true })).status).toBe("denied");
  expect((await invoke({ ...args, path: "../jobs.js" })).status).toBe("denied");
  expect((await invoke({ ...args, path: "node_modules/jobs.js" })).status).toBe("failed");
  expect(meter.handles).toHaveLength(0);
});

it.each(["change", "cancel", "ambiguous"])("scopeSymbols rechecks the shared snapshot on %s", async action => {
  const ctrl = new AbortController(), path = "jobs.js", file = join(cwd, path);
  await fs.writeFile(file, "function run() {}\nfunction walk() {}\n" + (action === "ambiguous" ? "function run() {}" : ""));
  let done = false;
  const meter = measureReads(async () => {
    if (done) return;
    done = true;
    if (action === "cancel") ctrl.abort();
    else { await fs.rename(file, join(cwd, "old.js")); await fs.writeFile(file, "function run() { return 2; }"); }
  });
  const result = await invoke({ path, scopeSymbols: ["run", "walk"], versioned: true }, { signal: ctrl.signal });
  expect(done).toBe(true);
  expect(result.status).toBe(action === "cancel" ? "cancelled" : "failed");
  expect(result.error?.message ?? "").not.toContain("[1,3]");
  expect(result.output).toBeUndefined();
  expect(meter.handles[0]?.fd).toBe(-1);
});

it("scopeSymbol resolves static quoted keys and ignores dynamic lookups", async () => {
  const path = "keys.ts";
  await fs.writeFile(join(cwd, path), [
    'const a = { "run"() {} };',
    "const b = { ['nested']: { [/* key */ 'run']: () => 2 } };",
    'api["sub"].run = function() {};',
    'api.sub["run"] = () => 4;',
    'const dynamic = { [run]() {} };',
    'dynamic[run] = () => 6;',
    'api[key].run = () => 7;',
    'api["extra"] = { "run": () => 8 };',
  ].join("\n"));
  for (const [scopeSymbol, startLine] of [["a.run", 1], ["b.nested.run", 2], ["api.extra.run", 8]] as const)
    expect((await invoke({ path, scopeSymbol })).output).toMatchObject({ scopeSymbol, startLine });
  expect((await invoke({ path, scopeSymbol: "api.sub.run" })).error?.message).toContain("[3,4]");
  expect((await invoke({ path, scopeSymbol: "run" })).error?.message).toContain("[1,2,3,4,7,8]");
  for (const scopeSymbol of ["dynamic.run", "api.key.run"])
    expect((await invoke({ path, scopeSymbol })).status).toBe("failed");
});

it("scopeSymbols rejects an ambiguous bracket reassignment as a whole", async () => {
  const path = "reassign.js";
  await fs.writeFile(join(cwd, path), 'const api = { run() {} };\napi["run"] = () => 1;\nfunction save() {}');
  const result = await invoke({ path, scopeSymbols: ["api.run", "save"], versioned: true });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/scopeSymbols\[0\].*\[1,2\]/);
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
});

it("scopeSymbol follows TypeScript angle assertions only to the bound value", async () => {
  const path = "assertions.ts";
  await fs.writeFile(join(cwd, path), [
    "const run = <Runner> /* comment */ (() => 1);",
    "const api = <Api>{ run: () => 2 };",
    "const wrapped = <Runner>factory(() => 3);",
  ].join("\n"));
  expect((await invoke({ path, scopeSymbol: "run" })).error?.message).toContain("[1,2]");
  expect((await invoke({ path, scopeSymbol: "api.run" })).output).toMatchObject({ startLine: 2 });
  expect((await invoke({ path, scopeSymbol: "wrapped" })).status).toBe("failed");
});

it.each(["js", "ts", "tsx"])("does not skip class expressions when qualifying members in %s", async extension => {
  const path = "builder." + extension;
  const lines = [
    "class Outer {",
    "  nested = class Inner {",
    "    run() { return 1; }",
    "  };",
    "  run() { return 2; }",
    "}",
    "function build() {",
    "  const Client = (class {",
    "    request() { return 3; }",
    "  });",
    "  register(class {",
    "    request() { return 4; }",
    "  });",
    "}",
  ];
  const source = lines.join("\r\n");
  await fs.writeFile(join(cwd, path), source);
  const run = await invoke({ path, scopeSymbol: "Outer.run", versioned: true });
  expect(run.output).toMatchObject({ content: lines[4], scopeLine: 5, sha256: createHash("sha256").update(source).digest("hex") });
  const batch = await invoke({ path, scopeSymbols: ["build.Client.request", "Outer.nested.run"] });
  expect(batch.output).toMatchObject({ ranges: [{ content: lines[2] }, { content: lines[8] }] });
  expect((await invoke({ path, scopeSymbol: "request" })).error?.message).toContain("[9,12]");
  expect((await invoke({ path, scopeSymbol: "build.request" })).error?.message).toContain("No supported declaration");
  expect((await invoke({ path, scopeLine: 12 })).output).toMatchObject({ content: lines[11] });
});

it("never attributes a sole anonymous class method to an enclosing factory", async () => {
  const path = "factory.js";
  await fs.writeFile(join(cwd, path), "function build() {\n  return class {\n    fetch() { return 1; }\n  };\n}\n");
  const wrong = await invoke({ path, scopeSymbol: "build.fetch", versioned: true });
  expect(wrong.status).toBe("failed");
  expect(wrong.output).toBeUndefined();
  expect(wrong.evidence).toBeUndefined();
  expect((await invoke({ path, scopeSymbol: "fetch" })).output).toMatchObject({ scopeLine: 3 });
});
