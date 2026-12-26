import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { readFileTool } from "./tools/read-file.js";
import { fileLockEntryCount } from "./file-coordination.js";

vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(),
  open: (...args: Parameters<typeof fs.open>) => fs.open(...args),
}));
let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "ar-tail-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true, maxRetries: 8 }); });

function setup(signal = new AbortController().signal, allow = true) {
  const registry = new ToolRegistry(); registry.register(readFileTool);
  const orchestrator = new ToolOrchestrator({ registry, workspaceRoot: root });
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }], defaultEffect: "deny" },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { maxOutputBytes: 100000 } },
  };
  return { spec: registry.specs().find(tool => tool.name === "read_file")!,
    run: async (args: Record<string, unknown>) => {
      const id = newToolCallId();
      return orchestrator.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
        call: { id, name: "read_file", args: { path: "build.log", ...args } } }, ctx);
    } };
}

it("returns only the final requested lines, with original separators and no inferred line count/hash", async () => {
  const text = "earlier diagnostic\n中文\r\nlast\n";
  await fs.writeFile(join(root, "build.log"), text);
  const { spec, run } = setup();
  expect(spec.inputSchema.properties).toHaveProperty("tailLines");
  const result = await run({ tailLines: 2 });
  expect(result).toMatchObject({ status: "success", output: {
    requestedTailLines: 2, returnedLines: 2, tailComplete: true, wholeFile: false,
    startByte: Buffer.byteLength("earlier diagnostic\n"), endByte: Buffer.byteLength(text),
    bytes: Buffer.byteLength(text), content: "中文\r\nlast\n",
  } });
  for (const key of ["sha256", "totalLines", "startLine", "endLine"]) expect(result.output).not.toHaveProperty(key);
});
it.each(["", "a", "\n", "a\n\n", "a\r\nb"])("counts actual lines and handles short/empty files exactly: %j", async text => {
  await fs.writeFile(join(root, "build.log"), text);
  const count = text === "" ? 0 : text.split("\n").length - Number(text.endsWith("\n"));
  expect((await setup().run({ tailLines: 100 })).output).toMatchObject({
    requestedTailLines: 100, returnedLines: count, tailComplete: true, wholeFile: true, startByte: 0,
    endByte: Buffer.byteLength(text), content: text,
  });
});
it("recognizes a complete UTF-8 line at the exact byte boundary but skips a clipped prefix", async () => {
  const { run } = setup();
  await fs.writeFile(join(root, "build.log"), "discard\n中文\nlast");
  expect((await run({ tailLines: 2, maxBytes: Buffer.byteLength("中文\nlast") })).output).toMatchObject({
    tailComplete: true, returnedLines: 2, content: "中文\nlast", startByte: 8,
  });
  expect((await run({ tailLines: 2, maxBytes: Buffer.byteLength("中文\nlast") - 1 })).output).toMatchObject({
    tailComplete: false, returnedLines: 1, content: "last", startByte: Buffer.byteLength("discard\n中文\n"),
  });
  expect((await run({ tailLines: 1, maxBytes: 2 })).output).toMatchObject({
    tailComplete: false, returnedLines: 0, content: "", wholeFile: false,
  });
});
it("bounds physical suffix reads of large files, even with short native reads", async () => {
  const path = join(root, "build.log"), bytes = 20 * 1024 * 1024;
  const tail = Buffer.from("\nlog\r\nfinal diagnostic");
  const writer = await fs.open(path, "w");
  try { await writer.write(tail, 0, tail.length, bytes - tail.length); } finally { await writer.close(); }
  const open = fs.open.bind(fs); let readBytes = 0; const positions: number[] = [];
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args); const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async (...args: Parameters<typeof handle.read>) => {
      const [buffer, offset, length, position] = args as unknown as [Buffer, number, number, number];
      // Fail fast in the baseline rather than walking millions of 3-byte reads.
      if (!Number.isInteger(position) || position < bytes - 25) throw new Error("read outside expected bounded suffix");
      const result = await read(buffer, offset, Math.min(length, 3), position);
      readBytes += result.bytesRead; positions.push(position); return result;
    });
    return handle;
  });
  expect((await setup().run({ tailLines: 2, maxBytes: 24 })).output).toMatchObject({
    bytes, scannedBytes: 25, returnedLines: 2, tailComplete: true, wholeFile: false, content: "log\r\nfinal diagnostic",
  });
  expect(readBytes).toBe(25);
  expect(positions.every(position => position >= bytes - 25)).toBe(true);
});
it("fails instead of decoding invalid UTF-8 as exact evidence", async () => {
  await fs.writeFile(join(root, "build.log"), Buffer.from([0x61, 0x0a, 0xff]));
  const result = await setup().run({ tailLines: 1 });
  expect(result.status).toBe("failed"); expect(result.output).toBeUndefined();
});
it("rejects schema conflict and invalid line counts without opening a file", async () => {
  await fs.writeFile(join(root, "build.log"), "test");
  const open = vi.spyOn(fs, "open");
  const { run } = setup();
  for (const selector of [{ tailLines: 0 }, { tailLines: 2001 }, { tailLines: 1.5 }, { versioned:true }, { anchor:"test" },
    { anchors:["a","b"] }, { ranges:[{startLine:1,endLine:1}] }, { scopeLine:1 },
    { scopeSymbol:"x" }, { scopeSymbols:["x","y"] }, { offset:2 }, { limit:1 }, { scan:"window" }]) {
    const result = await run({ tailLines: 1, ...selector });
    expect(result).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  }
  expect(open).not.toHaveBeenCalled();
});
it("preserves legacy whole-file and existing paged response", async () => {
  await fs.writeFile(join(root, "build.log"), "a\nb");
  const { run } = setup();
  expect((await run({})).output).toBe("a\nb");
  expect((await run({ offset: 2, limit: 1 })).output).toMatchObject({ totalLines: 2, startLine: 2, content: "b" });
});
it("does not leak a result when the opened target grows during read", async () => {
  const path = join(root, "build.log");
  await fs.writeFile(path, "a\nb");
  const open = fs.open.bind(fs); let owned: Awaited<ReturnType<typeof fs.open>> | undefined; let grew = false;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args); owned = handle;
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async (...args: Parameters<typeof handle.read>) => {
      const result = await read(...args);
      if (!grew) { grew = true; await fs.appendFile(path, "c\n"); } return result;
    });
    return handle;
  });
  const result = await setup().run({ tailLines: 1 });
  expect(result.status).toBe("failed"); expect(result.output).toBeUndefined(); expect(result.evidence).toBeUndefined();
  expect(owned?.fd).toBe(-1); expect(fileLockEntryCount()).toBe(0);
});
it("honors denied reads, an escaping symlink, cancellation and regular file requirements", async () => {
  await fs.writeFile(join(root, "build.log"), "one");
  const outside = await fs.mkdtemp(join(tmpdir(), "ar-tail-outside-"));
  try {
    await fs.writeFile(join(outside, "secret"), "SECRET");
    await fs.symlink(outside, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    const args = { tailLines: 1 };
    expect(await setup(new AbortController().signal, false).run(args)).toMatchObject({ status: "denied" });
    expect((await setup().run({ ...args, path: "alias/secret" })).status).not.toBe("success");
    expect((await setup().run({ ...args, path: join(outside, "secret") })).status).not.toBe("success");
    expect(await setup(AbortSignal.abort()).run(args)).toMatchObject({ status: "cancelled" });
    expect((await setup().run({ ...args, path: "." })).status).not.toBe("success");
  } finally { await fs.rm(outside, { recursive: true, force: true }); }
});

it("cancels during a short native read and closes the descriptor", async () => {
  await fs.writeFile(join(root, "build.log"), "first\nlast");
  const open = fs.open.bind(fs), controller = new AbortController();
  let owned: Awaited<ReturnType<typeof fs.open>> | undefined;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args); owned = handle;
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async (...args: Parameters<typeof handle.read>) => {
      const result = await read(...args); controller.abort(); return result;
    });
    return handle;
  });
  expect(await setup(controller.signal).run({ tailLines: 1 })).toMatchObject({ status: "cancelled" });
  expect(owned?.fd).toBe(-1); expect(fileLockEntryCount()).toBe(0);
});

it("preserves an original UTF-8 BOM in complete returned bytes", async () => {
  const text = "\uFEFFone\r\n二";
  await fs.writeFile(join(root, "build.log"), text);
  const result = await setup().run({ tailLines: 2 });
  expect(result.output).toMatchObject({ content: text, wholeFile: true, tailComplete: true,
    startByte: 0, endByte: Buffer.byteLength(text) });
});
it("does not claim complete evidence for an oversized single final line", async () => {
  const text = "x".repeat(100 * 1024);
  await fs.writeFile(join(root, "build.log"), text);
  const result = await setup().run({ tailLines: 1 });
  expect(result.output).toMatchObject({ content: "", wholeFile: false, tailComplete: false,
    returnedLines: 0, scannedBytes: 50 * 1024 + 1, bytes: text.length, startByte: text.length });
});
