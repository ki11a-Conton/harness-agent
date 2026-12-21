import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolExecutionContext } from "@ar/contracts";
import { newAgentId, newSessionId, newToolCallId, newTurnId } from "@ar/contracts";
import * as sourceReader from "./indexed-source-reader.js";
import { grepFiles, repoTree, symbolSearch, walkFiles } from "./navigate.js";
import { GrepContext } from "./grep-context.js";
import { readFileTool } from "./tools/read-file.js";
import { grepSearchTool, repoTreeTool } from "./tools/navigation-tools.js";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";

// R3: verify actual traversal work and output through the unchanged production
// permission/sandbox pipeline. These are permanent RED/GREEN regressions.
let root: string;
let outside: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "ar-navigation-work-"));
  outside = await fs.mkdtemp(join(tmpdir(), "ar-navigation-outside-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});
async function write(path: string, contents = "needle\n"): Promise<void> {
  const target = join(root, path);
  await fs.mkdir(dirname(target), { recursive: true });
  await fs.writeFile(target, contents);
}
async function siblings(count = 12, deep = false): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await write(`group-${String(i).padStart(2, "0")}/${deep ? "nested/" : ""}one.txt`);
  }
}
function context(): ToolExecutionContext {
  return {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(),
    signal: new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", pattern: "**/*", effect: "allow" }] },
    sandboxPolicy: {
      filesystem: { mode: "workspace-write", allowedPaths: [root] },
      network: { mode: "deny" }, process: { timeoutMs: 10_000, maxOutputBytes: 4096 },
    },
  };
}
async function run(name: "grep_search" | "repo_tree" | "read_file", args: Record<string, unknown>, ctx = context()) {
  const registry = new ToolRegistry(); registry.register(grepSearchTool); registry.register(repoTreeTool); registry.register(readFileTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  return orch.execute({
    id: newToolCallId(), sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
    call: { id: newToolCallId(), name, args },
  }, ctx);
}

describe("R3 navigation: global traversal stop", () => {
  it("propagates a nested callback stop across all ancestor/sibling directories", async () => {
    await siblings(12, true);
    const reads = vi.spyOn(fs, "readdir");
    const visited: string[] = [];
    const result: void = await walkFiles(root, ".", async (_abs, rel) => { visited.push(rel); return false; });
    expect(result).toBeUndefined(); // public Promise<void> remains unchanged
    expect(visited).toHaveLength(1);
    expect(reads).toHaveBeenCalledTimes(3); // root, first group, first nested
  });

  it("keeps directory callbacks and their entry-name contract while stopping", async () => {
    await siblings(3);
    const seen: Array<{ rel: string; names: string[] }> = [];
    await walkFiles(root, ".", async () => false, (names, _abs, rel) => { seen.push({ rel, names }); });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.rel).toBe(".");
    expect(seen[0]?.names.sort()).toEqual(["group-00", "group-01", "group-02"]);
    expect(seen[1]?.names).toEqual(["one.txt"]);
  });

  it("stops grep immediately when the first file fills the hit cap", async () => {
    await siblings();
    const reads = vi.spyOn(fs, "readdir");
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const hits = await grepFiles({ root, pattern: "needle", maxHits: 1 });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ line: 1, column: 1, text: "needle" });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenCalledTimes(1);
  });

  it("stops at a cap inside a multi-line file without entering later siblings", async () => {
    for (let i = 0; i < 8; i += 1) await write(`group-${i}/one.txt`, "needle\nneedle\nneedle\n");
    const reads = vi.spyOn(fs, "readdir");
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const result = await run("grep_search", { pattern: "needle", maxResults: 2 });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject([{ line: 1 }, { line: 2 }]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenCalledTimes(1);
  });

  it("also stops the unchanged regex symbol fallback globally", async () => {
    for (let i = 0; i < 10; i += 1) await write(`group-${i}/source.txt`, "export function KnownSymbol() {}\n");
    const reads = vi.spyOn(fs, "readdir");
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const result = await symbolSearch({ root, symbol: "KnownSymbol", maxHits: 1 });
    expect(result).toMatchObject({ fallback: true, hits: [{ name: "KnownSymbol", kind: "function" }] });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenCalledTimes(1);
  });
});

describe("grep_search scoped file globs", () => {
  it.each([
    ["src/**/*.ts", ["src/core/entry.ts", "src/entry.ts"]],
    ["src\\**\\*.ts", ["src/core/entry.ts", "src/entry.ts"]],
    ["**/src/*.ts", ["lib/src/entry.ts", "src/entry.ts"]],
    ["s?c/*/*.ts", ["src/core/entry.ts"]],
    ["./*.ts", ["entry.ts"]],
    ["*.ts", ["entry.ts", "lib/src/entry.ts", "src-old/entry.ts", "src/core/entry.ts", "src/entry.ts"]],
    ["src**.ts", []],
  ] as const)("matches %s relative to the selected directory", async (fileGlob, expected) => {
    for (const file of ["entry.ts", "src/entry.ts", "src/core/entry.ts", "src/skip.md",
      "lib/src/entry.ts", "src-old/entry.ts", "src/dist/ignored.ts"]) await write(`pkg/${file}`);
    await write("src/entry.ts");
    const result = await run("grep_search", { pattern: "needle", path: "pkg", fileGlob, includeSummary: true });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: true, scannedFiles: expected.length } });
    const { hits } = result.output as { hits: { file: string }[] };
    expect(hits.map(hit => hit.file).sort()).toEqual(expected.map(file => `pkg/${file}`));
  });

  it("only enumerates directories compatible with the literal prefix", async () => {
    await write("pkg/modules/app/src/entry.ts");
    await write("pkg/modules-alt/app/src/entry.ts");
    await write("pkg/modules/app-old/src/entry.ts");
    const reads = vi.spyOn(fs, "readdir");
    const result = await run("grep_search", { pattern: "needle", path: "pkg", fileGlob: "modules/app/*/*.ts", literal: true });
    expect(result.output).toMatchObject([{ file: "pkg/modules/app/src/entry.ts" }]);
    expect(reads.mock.calls.map(([dir]) => relative(root, String(dir)).split("\\").join("/")))
      .toEqual(["pkg", "pkg/modules", "pkg/modules/app", "pkg/modules/app/src"]);
  });

  it("anchors explicit file selections at their parent and never enumerates siblings", async () => {
    await write("pkg/src/entry.ts"); await write("pkg/src/other.ts");
    const reads = vi.spyOn(fs, "readdir");
    const args = { pattern: "needle", path: "pkg/src/entry.ts", literal: true };
    expect((await run("grep_search", { ...args, fileGlob: "./entry.ts" })).output).toMatchObject([{ file: "pkg/src/entry.ts" }]);
    expect((await run("grep_search", { ...args, fileGlob: "src/entry.ts" })).output).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("grep_search per-file match budgets", () => {
  it.each([true, false])("samples distinct files and reports only proven omissions, literal=%s", async literal => {
    await write("src/dense.ts", "target a\r\ncontext a\r\ntarget b\r\ncontext b\r\ntarget c\r\n");
    await write("src/exact.ts", "target x\r\ncontext x\r\ntarget y\r\n");
    await write("src/skip.md", "target ignored\n");
    await write("outside.ts", "target outside selection\n");
    const args = { pattern: "target", path: "src", fileGlob: "*.ts", literal, maxResults: 8, maxResultsPerFile: 2 };
    const hitLines = [
      { file: "src/dense.ts", line: 1 }, { file: "src/dense.ts", line: 3 },
      { file: "src/exact.ts", line: 1 }, { file: "src/exact.ts", line: 3 },
    ];
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const result = await run("grep_search", { ...args, contextLines: 1 });
    expect(result.status).toBe("success");
    expect(files).toHaveBeenCalledTimes(2);
    expect(result.output).toMatchObject({
      summary: { complete: false, limitReached: false, filesLimitedByPerFileCap: 1, scannedFiles: 2 },
      hits: expect.arrayContaining(hitLines.map(hit => expect.objectContaining(hit))),
    });
    const output = result.output as { hits: unknown[]; context: { file: string; line: number }[] };
    expect(output.hits).toHaveLength(4);
    expect(output.context.map(row => row.line).sort()).toEqual([2, 2, 4]);
    const exact = await run("grep_search", { ...args, path: "src/exact.ts" });
    expect(exact.output).toMatchObject({ summary: { complete: true, limitReached: false } });
    expect(exact.output).not.toHaveProperty("summary.filesLimitedByPerFileCap");
  });

  it("keeps the global early stop and the legacy array contract", async () => {
    for (const file of ["a", "b", "c", "d"]) await write(file + ".ts", "needle\n".repeat(6));
    const args = { pattern: "needle", literal: true, maxResults: 3 };
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const legacy = await run("grep_search", args);
    expect(files).toHaveBeenCalledTimes(1);
    expect(Array.isArray(legacy.output)).toBe(true);
    files.mockClear();
    const spread = await run("grep_search", { ...args, maxResultsPerFile: 1 });
    expect(files).toHaveBeenCalledTimes(3);
    expect(spread.output).toMatchObject({ summary: { complete: false, limitReached: true, scannedFiles: 3 } });
    const { hits } = spread.output as { hits: { file: string }[] };
    expect(new Set(hits.map(row => row.file)).size).toBe(3);
    expect(hits).toHaveLength(3);
  });

  it.each([0, -1, 1.5, 5001])("rejects invalid per-file budget %s", maxResultsPerFile => {
    expect(grepSearchTool.inputSchema.safeParse({ pattern: "a", maxResultsPerFile }).success).toBe(false);
  });
});

describe("grep_search with neighboring source lines", () => {
  it("keeps sibling hits and reports a changed source in all output formats", async () => {
    await write("changing.txt");
    await write("stable.txt");
    const read = sourceReader.readIndexedSource;
    vi.spyOn(sourceReader, "readIndexedSource").mockImplementation((path, options) => {
      if (path === join(root, "changing.txt")) throw new sourceReader.IndexedSourceError("SOURCE_CHANGED", "source changed during read");
      return read(path, options);
    });
    const args = { pattern: "needle", literal: true };
    const detailed = await run("grep_search", { ...args, maxResultsPerFile: 1, contextLines: 1 });
    expect(detailed.status).toBe("success");
    expect(detailed.output).toMatchObject({
      hits: [{ file: "stable.txt" }], context: [],
      summary: { complete: false, changedFiles: 1, scannedFiles: 1, unreadableFiles: 0, limitReached: false },
    });
    const counted = await run("grep_search", { ...args, outputMode: "count" });
    expect(counted.output).toMatchObject({
      counts: [{ file: "stable.txt", matchingLines: 1 }],
      summary: { matchingFiles: 1, matchingLines: 1, changedFiles: 1, scanComplete: false, complete: false },
    });
    const legacy = await run("grep_search", args);
    expect(legacy.status).toBe("failed");
    expect(legacy.error?.message).toContain("1 file(s) changed during the scan");
    expect(legacy.output).toMatchObject([{ file: "stable.txt" }]);
  });

  it.each([true, false])("merges overlapping windows from one file read, literal=%s", async literal => {
    await write("src/settings.txt", "first\nneedle one\nshared\nneedle two\nlast\n");
    await write("elsewhere.txt", "needle outside the scope\n");
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const result = await run("grep_search", { pattern: "needle", path: "src/settings.txt", contextLines: 1, literal });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({
      summary: { complete: true },
      hits: [{ file: "src/settings.txt", line: 2, column: 1 }, { file: "src/settings.txt", line: 4, column: 1 }],
      context: [
        { file: "src/settings.txt", line: 1, text: "first" },
        { file: "src/settings.txt", line: 3, text: "shared" },
        { file: "src/settings.txt", line: 5, text: "last" },
      ],
    });
    expect(files).toHaveBeenCalledTimes(1);
  });

  it("retains the legacy array and summary shapes when the option is absent", async () => {
    await write("settings.txt", "start\nneedle\nend\n");
    const args = { pattern: "needle", literal: true, path: "settings.txt" };
    const hit = { file: "settings.txt", line: 2, column: 1, text: "needle" };
    expect((await run("grep_search", args)).output).toEqual([hit]);
    const detailed = await run("grep_search", { ...args, includeSummary: true });
    expect(detailed.output).toMatchObject({ summary: { complete: true }, hits: [hit] });
    expect(detailed.output).not.toHaveProperty("context");
  });

  it("reports output limits and keeps complete JSON rows for large windows", async () => {
    await write("many.txt", `needle ${"\t".repeat(1700)}\n${"\t".repeat(900)}\n`.repeat(100));
    const result = await run("grep_search", { pattern: "needle", literal: true, path: "many.txt", maxResults: 1000, contextLines: 2 });
    expect(result.status).toBe("success");
    expect(result.metadata).toMatchObject({ complete: false, limitReached: true, outputLimitReached: true, contextTruncated: true });
    const output = result.output as { context: { truncated?: true }[] };
    expect(output.context.some(row => row.truncated)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.output), "utf8")).toBeLessThanOrEqual(32 * 1024);
  });

  it("marks a clipped UTF-8 context line without turning it into a missing search result", async () => {
    await write("settings.txt", `needle\n${"😃".repeat(500)}\n`);
    const result = await run("grep_search", { pattern: "needle", literal: true, path: "settings.txt", contextLines: 2 });
    const output = result.output as { summary: Record<string, unknown>; context: { line: number; text: string; truncated?: true }[] };
    expect(output.summary).toMatchObject({ complete: true, contextTruncated: true });
    expect(output.context).toHaveLength(1);
    expect(output.context[0]).toMatchObject({ line: 2, truncated: true });
    expect(output.context[0]!.text).toMatch(/^😃+$/u);
    expect(output.context[0]!.text.length).toBeLessThan(1000);
  });

  it.each([undefined, 1])("does not open a file on denied or cancelled context search, maxResultsPerFile=%s", async maxResultsPerFile => {
    await write("settings.txt");
    await fs.writeFile(join(outside, "settings.txt"), "needle outside workspace");
    const args = { pattern: "needle", contextLines: 2, path: "settings.txt", maxResultsPerFile };
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const denied = await run("grep_search", args, { ...context(), permissions: { rules: [], defaultEffect: "deny" } });
    const blocked = await run("grep_search", { ...args, path: join(outside, "settings.txt") });
    const control = new AbortController(); control.abort();
    const cancelled = await run("grep_search", args, { ...context(), signal: control.signal });
    expect([denied.status, blocked.status, cancelled.status]).toEqual(["denied", "denied", "cancelled"]);
    expect(files).not.toHaveBeenCalled();
  });
});

describe("R3 navigation: real directory entries and work bounds", () => {
  it("returns all 66 immediate directories including empty ones with one read", async () => {
    await fs.mkdir(join(root, "a-hit"));
    await fs.mkdir(join(root, "empty"));
    for (let i = 0; i < 64; i += 1) await write(`z${String(i).padStart(2, "0")}/sub/tail.txt`);
    const reads = vi.spyOn(fs, "readdir");
    const result = await run("repo_tree", { depth: 1, maxEntries: 1000 });
    expect(result.status).toBe("success");
    expect(result.output).toHaveLength(66);
    expect(result.output).toContainEqual({ path: "empty", type: "dir", depth: 1 });
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("performs no listing at absolute depth zero", async () => {
    await siblings(12, true);
    const reads = vi.spyOn(fs, "readdir");
    expect(await repoTree({ root, depth: 0 })).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });

  it("counts real directories toward the entry cap and stops before descent", async () => {
    await siblings(12, true);
    const reads = vi.spyOn(fs, "readdir");
    const result = await run("repo_tree", { depth: 6, maxEntries: 1 });
    expect(result.status).toBe("success");
    expect(result.output).toHaveLength(1);
    expect(result.output).toMatchObject([{ type: "dir", depth: 1 }]);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("shares one cap for mixed files and directories and preserves path sort", async () => {
    await write("top.txt"); await write("full/child.txt"); await fs.mkdir(join(root, "empty"));
    const result = await repoTree({ root, maxEntries: 10 });
    expect(result).toEqual([
      { path: "empty", type: "dir", depth: 1 },
      { path: "full", type: "dir", depth: 1 },
      { path: "full/child.txt", type: "file", depth: 2 },
      { path: "top.txt", type: "file", depth: 1 },
    ]);
    const capped = await repoTree({ root, maxEntries: 2 });
    expect(capped).toHaveLength(2);
    expect(capped.every((entry) => entry.depth <= 2)).toBe(true);
  });

  it("prunes recursion exactly at the root-relative depth boundary", async () => {
    await write("a/b/c/leaf.txt");
    const reads = vi.spyOn(fs, "readdir");
    expect(await repoTree({ root, depth: 2 })).toEqual([
      { path: "a", type: "dir", depth: 1 }, { path: "a/b", type: "dir", depth: 2 },
    ]);
    expect(reads).toHaveBeenCalledTimes(2); // root and a; never a/b
  });

  it("keeps verified ancestors for a nonempty subpath and root-relative depth", async () => {
    await write("a/b/leaf.txt");
    expect(await repoTree({ root, relPath: "a/b" })).toEqual([
      { path: "a", type: "dir", depth: 1 },
      { path: "a/b", type: "dir", depth: 2 },
      { path: "a/b/leaf.txt", type: "file", depth: 3 },
    ]);
    const reads = vi.spyOn(fs, "readdir");
    expect(await repoTree({ root, relPath: "a/b", depth: 2 })).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });

  it("counts subpath ancestors toward the same cap", async () => {
    await write("a/b/leaf.txt");
    expect(await repoTree({ root, relPath: "a/b", maxEntries: 1 })).toEqual([
      { path: "a", type: "dir", depth: 1 },
    ]);
    expect(await repoTree({ root, relPath: "a/b", maxEntries: 2 })).toEqual([
      { path: "a", type: "dir", depth: 1 }, { path: "a/b", type: "dir", depth: 2 },
    ]);
  });

  it("keeps missing and empty directories as empty output", async () => {
    expect(await repoTree({ root })).toEqual([]);
    expect(await repoTree({ root, relPath: "missing" })).toEqual([]);
    await fs.mkdir(join(root, "empty"));
    expect(await repoTree({ root, relPath: "empty" })).toEqual([]);
  });

  it("does not invent ancestor directories for a file path", async () => {
    await write("a/leaf.txt");
    expect(await repoTree({ root, relPath: "a/leaf.txt" })).toEqual([]);
  });

  it("treats an unreadable directory as empty rather than fabricating entries", async () => {
    const reads = vi.spyOn(fs, "readdir").mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    expect(await repoTree({ root })).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

describe("R3 navigation: production security controls", () => {
  it("accepts a trusted root directory alias while keeping repository-relative output", async () => {
    await write("visible/leaf.txt");
    const alias = join(outside, "root-alias");
    await fs.symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    expect(await repoTree({ root: alias })).toEqual([
      { path: "visible", type: "dir", depth: 1 }, { path: "visible/leaf.txt", type: "file", depth: 2 },
    ]);
  });

  it("skips generated, VCS, dependency and directory symlink entries before descent", async () => {
    for (const path of [".git", "node_modules", "dist", "build", "coverage"]) await write(`${path}/secret.txt`);
    await fs.writeFile(join(outside, "secret.txt"), "needle outside\n");
    await fs.symlink(outside, join(root, "external-link"), process.platform === "win32" ? "junction" : "dir");
    await write("visible/leaf.txt");
    const reads = vi.spyOn(fs, "readdir");
    expect(await repoTree({ root })).toEqual([
      { path: "visible", type: "dir", depth: 1 }, { path: "visible/leaf.txt", type: "file", depth: 2 },
    ]);
    expect(reads.mock.calls.map(([path]) => relative(root, String(path)) || ".")).toEqual([".", "visible"]);
  });

  it("does not follow a directory symlink supplied as the subtree", async () => {
    await fs.writeFile(join(outside, "secret.txt"), "needle outside\n");
    await fs.symlink(outside, join(root, "external-link"), process.platform === "win32" ? "junction" : "dir");
    const reads = vi.spyOn(fs, "readdir");
    expect(await repoTree({ root, relPath: "external-link" })).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });

  it("does not follow a symlink ancestor of the selected subtree", async () => {
    await fs.mkdir(join(outside, "nested"));
    await fs.writeFile(join(outside, "nested", "secret.txt"), "needle outside\n");
    await fs.symlink(outside, join(root, "external-link"), process.platform === "win32" ? "junction" : "dir");
    const reads = vi.spyOn(fs, "readdir");
    expect(await repoTree({ root, relPath: "external-link/nested" })).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });

  it("rejects a denied permission before any directory read", async () => {
    await siblings();
    const reads = vi.spyOn(fs, "readdir");
    const ctx = context(); ctx.permissions = { rules: [], defaultEffect: "deny" };
    const result = await run("repo_tree", {}, ctx);
    expect(result.status).toBe("denied");
    expect(reads).not.toHaveBeenCalled();
  });

  it("rejects an outside path through the real sandbox before any directory read", async () => {
    await fs.writeFile(join(outside, "outside.txt"), "secret\n");
    const reads = vi.spyOn(fs, "readdir");
    const result = await run("repo_tree", { path: outside });
    expect(result.status).toBe("denied");
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("grep source line boundaries", () => {
  it.each([
    { text: "", blankLines: [] },
    { text: "value\n", blankLines: [] },
    { text: "value", blankLines: [] },
    { text: "\n", blankLines: [1] },
    { text: "value\n\n", blankLines: [2] },
    { text: "\r\n\r\nend", blankLines: [1, 2] },
    { text: "value\r\n\r\n", blankLines: [2] },
  ])("returns only blank lines that read_file can address in $text", async ({ text, blankLines }) => {
    const path = "sample.txt";
    await write(path, text);
    const result = await run("grep_search", { path, pattern: "^$", maxResults: blankLines.length + 1, includeSummary: true });
    expect(result.status).toBe("success");
    const output = result.output as { hits: { line: number; text: string }[]; summary: { complete: boolean; limitReached: boolean } };
    expect(output.hits.map(hit => hit.line)).toEqual(blankLines);
    expect(output.summary).toMatchObject({ complete: true, limitReached: false });
    for (const hit of output.hits) {
      const page = await run("read_file", { path, offset: hit.line, limit: 1 });
      expect(page.output).toMatchObject({ startLine: hit.line, endLine: hit.line, content: hit.text });
    }
  });

  it.each([false, true])("matches literal CR inside lines and returns readable context, literal=%s", async literal => {
    const path = "mixed.txt";
    await write(path, "first\r\nkeep\r\r\nlast\nend\r");
    const result = await run("grep_search", { path, pattern: "\r", literal, contextLines: 1 });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({
      hits: [{ line: 2, column: 5, text: "keep\r" }, { line: 4, column: 4, text: "end\r" }],
      context: [{ line: 1, text: "first" }, { line: 3, text: "last" }],
    });
  });

  it.each([false, true])("keeps a final real blank line as match context, literal=%s", async literal => {
    const path = "context.txt";
    await write(path, "needle\n\n");
    const result = await run("grep_search", { path, pattern: "needle", literal, contextLines: 2 });
    expect(result.output).toMatchObject({ hits: [{ line: 1 }], context: [{ line: 2, text: "" }] });
  });
});

describe("long-line grep excerpts", () => {
  const name = "wide.txt";
  type Excerpt = { text: string; column: number; textStartColumn: number; matchEndColumn: number };
  it.each([true, false])("returns the full matching span when it fits, literal=%s", async literal => {
    const needle = "BEGIN_" + "数".repeat(1480) + "_END";
    const line = "🙂".repeat(1401) + needle + "z".repeat(800);
    await write(name, line + "\r\n");
    const res = await run("grep_search", { path: name, pattern: literal ? needle : "BEGIN_数+_END", literal, contextLines: 1 });
    expect(res.status).toBe("success");
    const { hits } = res.output as { hits: Excerpt[] };
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.text).toContain(needle);
    expect(hit).toMatchObject({ column: 2803, matchEndColumn: 2803 + needle.length, truncated: true });
    expect(hit.text.length).toBeLessThanOrEqual(2000);
    expect(hit.text).toBe(line.slice(hit.textStartColumn - 1, hit.textStartColumn - 1 + hit.text.length));
    expect(hit.text.slice(hit.column - hit.textStartColumn, hit.matchEndColumn - hit.textStartColumn)).toBe(needle);
    expect(hit.text).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it.each([
    { pattern: "x{2000}", line: "🙂".repeat(1200) + "x".repeat(2000) + "suffix", match: 2000, visible: 2000 },
    { pattern: "x+", line: "🙂".repeat(1200) + "x".repeat(3200) + "suffix", match: 3200, visible: 2000 },
    { pattern: "$", line: "🙂".repeat(1200), match: 0, visible: 0 },
    { pattern: "(?=\\uDE42)", line: "x".repeat(2200) + "🙂tail", match: 0, visible: 0 },
    { pattern: "\\uDE42y+", line: "x".repeat(2200) + "🙂" + "y".repeat(2400), match: 2401, visible: 1999 },
  ])("uses original columns for $pattern even at Unicode and empty-span boundaries", async ({ pattern, line, match, visible }) => {
    await write(name, line);
    const result = await run("grep_search", { path: name, pattern });
    expect(result.status).toBe("success");
    const [hit] = result.output as Excerpt[];
    const found = new RegExp(pattern, "i").exec(line)!;
    expect(hit).toMatchObject({ column: found.index + 1, matchEndColumn: found.index + match + 1, truncated: true });
    const start = hit!.textStartColumn - 1;
    expect(hit!.text.length).toBeLessThanOrEqual(2000);
    expect(hit!.text).toBe(line.slice(start, start + hit!.text.length));
    expect(hit!.text).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(hit!.column).toBeGreaterThanOrEqual(hit!.textStartColumn);
    expect(hit!.column).toBeLessThanOrEqual(hit!.textStartColumn + hit!.text.length);
    expect(hit!.text.slice(found.index - start, found.index - start + match)).toBe(found[0].slice(0, visible));
  });
});

describe("grep_search files output", () => {
  it.each([true, false])("reports unique readable paths and exact file coverage, literal=%s", async literal => {
    await write("source/dense.ts", "shared marker with private snippet\n".repeat(20));
    await write("source/副本.ts", "SHARED MARKER\n");
    await write("source/unrelated.ts", "other");
    await write("source/skip.md", "shared marker");
    await write("outside.ts", "shared marker");
    const args = { outputMode: "files", pattern: literal ? "shared marker" : "^shared\\smarker",
      path: "source", fileGlob: "*.ts", literal, maxResults: 2 };
    const exact = await run("grep_search", args);
    const output = exact.output as { files: string[]; summary: { complete: boolean } };
    expect(exact.status).toBe("success");
    expect(output).toMatchObject({ summary: { complete: true, limitReached: false, scannedFiles: 3 } });
    expect(output.files.sort()).toEqual(["source/dense.ts", "source/副本.ts"]);
    expect(JSON.stringify(output)).not.toContain("private snippet");
    expect(output).not.toHaveProperty("hits");
    expect((await run("read_file", { path: "source/副本.ts" })).output).toBe("SHARED MARKER\n");
    expect((await run("grep_search", { ...args, caseSensitive: true })).output)
      .toMatchObject({ files: ["source/dense.ts"], summary: { complete: true } });
    const limited = await run("grep_search", { ...args, maxResults: 1 });
    expect(limited.output).toMatchObject({ files: [expect.any(String)], summary: { complete: false, limitReached: true } });
    expect((await run("grep_search", { ...args, pattern: "absent" })).output)
      .toMatchObject({ files: [], summary: { complete: true } });
  });

  it("retains partial evidence when a selected text source cannot be scanned", async () => {
    await write("ok.txt");
    await write("large.txt", "z".repeat(512 * 1024 + 1));
    await write("binary.txt", "needle\u0000");
    const args = { pattern: "needle", outputMode: "files", literal: true };
    expect((await run("grep_search", args)).output).toMatchObject({ files: ["ok.txt"],
      summary: { complete: false, limitReached: false, skippedOversizedFiles: 1, skippedBinaryFiles: 1 } });
    expect((await run("grep_search", { ...args, path: "missing" })).output)
      .toMatchObject({ files: [], summary: { complete: false, unavailableScope: true } });
    expect((await run("grep_search", { ...args, path: "ok.txt", maxResults: 1 })).output)
      .toMatchObject({ files: ["ok.txt"], summary: { complete: true, limitReached: false } });
  });

  it("caps serialized UTF-8 paths on whole entries and says why the scan stopped", async () => {
    const expected = new Set<string>();
    for (let i = 0; i < 225; i++) {
      const path = String(i) + "-" + "界".repeat(49) + ".txt";
      expected.add(path);
      await write(path);
    }
    const result = await run("grep_search", { outputMode: "files", pattern: "needle", maxResults: 400, literal: true });
    const output = result.output as { files: string[]; summary: object };
    expect(output.summary).toMatchObject({ complete: false, limitReached: true, outputLimitReached: true });
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(32 * 1024);
    expect(output.files.length).toBeGreaterThan(0);
    expect(new Set(output.files).size).toBe(output.files.length);
    expect(output.files.length).toBeLessThan(expected.size);
    expect(output.files.every(path => expected.has(path))).toBe(true);
  });

  it("preserves default line output and validates incompatible line options before reading", async () => {
    await write("ok.txt");
    const args = { pattern: "needle", literal: true };
    const legacy = await run("grep_search", args);
    expect(legacy.output).toEqual([{ file: "ok.txt", line: 1, column: 1, text: "needle" }]);
    expect((await run("grep_search", { ...args, outputMode: "content" })).output).toEqual(legacy.output);
    const reads = vi.spyOn(sourceReader, "readIndexedSource");
    for (const extra of [{ contextLines: 1 }, { maxResultsPerFile: 1 }]) {
      expect((await run("grep_search", { ...args, outputMode: "files", ...extra })).status).toBe("failed");
    }
    const denied = await run("grep_search", { ...args, outputMode: "files" },
      { ...context(), permissions: { rules: [], defaultEffect: "deny" } });
    expect(denied.status).toBe("denied");
    const controller = new AbortController();
    controller.abort();
    expect((await run("grep_search", { ...args, outputMode: "files" }, { ...context(), signal: controller.signal })).status)
      .toBe("cancelled");
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("grep_search matching-line counts", () => {
  it.each([true, false])("ranks all eligible files before applying maxResults, literal=%s", async literal => {
    await write("src/a.ts", "private snippet Key Key\r\n");
    await write("src/b.ts", "KEY\nKey\n");
    await write("src/副本.ts", "key key\r\nkey\nKEY");
    await write("src/z.ts", "nothing");
    await write("src/no.md", "Key\n".repeat(5));
    await write("outside.ts", "Key\n".repeat(6));
    const args = { path: "src", fileGlob: "*.ts", outputMode: "count", literal, pattern: literal ? "Key" : "\\bkey\\b" };
    const reads = vi.spyOn(sourceReader, "readIndexedSource");
    const limited = await run("grep_search", { ...args, maxResults: 1 });
    expect(limited.status).toBe("success");
    expect(reads).toHaveBeenCalledTimes(4);
    expect(limited.output).toMatchObject({
      summary: { scanComplete: true, complete: false, limitReached: true, scannedFiles: 4, matchingFiles: 3, matchingLines: 6 },
      counts: [{ file: "src/副本.ts", matchingLines: 3 }],
    });
    expect(limited.metadata).toEqual((limited.output as { summary: object }).summary);
    const exact = await run("grep_search", { ...args, maxResults: 3 });
    expect(exact.output).toMatchObject({
      summary: { scanComplete: true, complete: true, limitReached: false, matchingFiles: 3, matchingLines: 6 },
      counts: [{ file: "src/副本.ts", matchingLines: 3 }, { file: "src/b.ts", matchingLines: 2 }, { file: "src/a.ts", matchingLines: 1 }],
    });
    expect(exact.output).not.toHaveProperty("hits");
    expect(JSON.stringify(exact)).not.toContain("private snippet");
    expect((await run("grep_search", { ...args, path: "src/a.ts" })).output).toMatchObject({
      counts: [{ file: "src/a.ts", matchingLines: 1 }], summary: { matchingLines: 1, scanComplete: true },
    });
    expect((await run("grep_search", { ...args, pattern: "absent" })).output).toMatchObject({
      counts: [], summary: { matchingFiles: 0, matchingLines: 0, complete: true, scanComplete: true },
    });
  });

  it("counts physical lines including blank lines without inventing an EOF match", async () => {
    await write("empty", "");
    await write("a", "\r\n\nX\n");
    await write("b", "Y\r\n\r\n");
    await write("c", "\n".repeat(512 * 1024));
    const result = await run("grep_search", { outputMode: "count", pattern: "^$" });
    expect(result.output).toMatchObject({
      summary: { matchingFiles: 3, matchingLines: 524291, scanComplete: true, complete: true },
      counts: [{ file: "c", matchingLines: 524288 }, { file: "a", matchingLines: 2 }, { file: "b", matchingLines: 1 }],
    });
    expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThan(1024);
  });

  it("keeps deterministic ties, exact fixed-string and case-sensitive behavior after repeated cuts", async () => {
    for (let i = 0; i < 25; i++) await write(i + ".ts", "a.b A.B\nacb\nA.B\n");
    await write("winner.ts", "a.b\n".repeat(6000));
    const result = await run("grep_search", { outputMode: "count", pattern: "a.b", literal: true, caseSensitive: true, maxResults: 3 });
    expect(result.output).toMatchObject({
      summary: { complete: false, scanComplete: true, matchingLines: 6025, matchingFiles: 26, limitReached: true },
      counts: [{ file: "winner.ts", matchingLines: 6000 }, { file: "0.ts", matchingLines: 1 }, { file: "1.ts", matchingLines: 1 }],
    });
  });

  it("distinguishes partial scans from clipped rankings without disclosing omitted files", async () => {
    await write("small", "needle\nneedle");
    await write("binary", "needle\0");
    await write("large", "x".repeat(512 * 1024 + 1));
    const args = { pattern: "needle", literal: true, outputMode: "count" };
    expect((await run("grep_search", args)).output).toMatchObject({
      counts: [{ file: "small", matchingLines: 2 }],
      summary: { matchingLines: 2, matchingFiles: 1, scanComplete: false, complete: false, limitReached: false,
        skippedBinaryFiles: 1, skippedOversizedFiles: 1 },
    });
    expect((await run("grep_search", { ...args, path: "missing" })).output).toMatchObject({
      counts: [], summary: { matchingFiles: 0, matchingLines: 0, unavailableScope: true, scanComplete: false, complete: false },
    });
  });

  it("bounds the serialized UTF-8 ranking while counting later matches", async () => {
    const names = Array.from({ length: 180 }, (_, i) => "名".repeat(62) + "_" + i);
    for (const name of names) await write(name);
    const result = await run("grep_search", { pattern: "needle", literal: true, maxResults: 200, outputMode: "count" });
    const output = result.output as { counts: { file: string }[]; summary: object };
    expect(output.summary).toMatchObject({ complete: false, scanComplete: true, matchingLines: 180, matchingFiles: 180,
      limitReached: true, outputLimitReached: true });
    expect(output.counts.length).toBeGreaterThan(0);
    expect(output.counts.length).toBeLessThan(180);
    expect(output.counts.map(c => c.file)).toEqual(names.sort().slice(0, output.counts.length));
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(32 * 1024);
  });

  it("checks permission, cancellation and line-only options before reading in count mode", async () => {
    await write("ok.txt");
    const args = { pattern: "needle", outputMode: "count" };
    const reads = vi.spyOn(sourceReader, "readIndexedSource");
    expect((await run("grep_search", { ...args, pattern: "(" })).status).toBe("failed");
    for (const extra of [{ contextLines: 1 }, { maxResultsPerFile: 1 }]) {
      expect((await run("grep_search", { ...args, ...extra })).status).toBe("failed");
    }
    expect((await run("grep_search", args, { ...context(), permissions: { rules: [], defaultEffect: "deny" } })).status).toBe("denied");
    const controller = new AbortController();
    controller.abort();
    expect((await run("grep_search", args, { ...context(), signal: controller.signal })).status).toBe("cancelled");
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("grep_search context under per-file sampling", () => {
  it.each([true, false])("preserves nearest evidence for later sampled files without extra reads, literal=%s", async literal => {
    const names = ["a", "b", "c", "d"];
    const padding = "// " + "z".repeat(720) + "\r\n";
    for (const name of names) {
      await write("config/" + name + ".cjs", padding.repeat(9)
        + "exports.name = '" + name + "';\r\nexports.enabled = false;\r\nexports.rate = 40;\r\n" + padding.repeat(9));
    }
    await write("config/excluded.md", "exports.enabled = false;\nnot eligible\n");
    await write("other/out.cjs", "exports.enabled = false;\nnot selected\n");
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const args = { pattern: "exports.enabled", path: "config", literal, maxResultsPerFile: 1, contextLines: 10, fileGlob: "*.cjs" };
    const result = await run("grep_search", args);
    expect(result.status).toBe("success");
    expect(files).toHaveBeenCalledTimes(4);
    const { hits, context: neighbors, summary } = result.output as {
      hits: { file: string; line: number }[]; context: { file: string; line: number; text: string }[]; summary: object;
    };
    expect(hits).toHaveLength(4);
    expect(summary).toMatchObject({ complete: true, scannedFiles: 4, contextTruncated: true });
    expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThanOrEqual(32 * 1024);
    expect(Buffer.byteLength(JSON.stringify(neighbors))).toBeLessThanOrEqual(8 * 1024 + 1);
    expect([...new Set(neighbors.map(row => row.file))]).toEqual(hits.map(row => row.file));
    for (const hit of hits) {
      const rows = neighbors.filter(row => row.file === hit.file);
      const lines = rows.map(row => row.line);
      expect(lines).toEqual([...new Set(lines)].sort((a, b) => a - b));
      expect(lines).not.toContain(hit.line);
      expect(rows.find(row => row.line === hit.line - 1)?.text).toBe("exports.name = '" + basename(hit.file, ".cjs") + "';");
      expect(rows.find(row => row.line === hit.line + 1)?.text).toBe("exports.rate = 40;");
    }
    // The sampling option does not change the match scan or the hits.
    const regular = await run("grep_search", { ...args, maxResultsPerFile: undefined });
    expect(regular.output).toMatchObject({ hits });
    expect((regular.output as { context: { file: string }[] }).context.every(row => row.file === hits[0]!.file)).toBe(true);
  });

  it("does not evict readable neighbors for a JSON-escaped row that still cannot fit", () => {
    const sample = new GrepContext(1, true);
    for (let i = 0; i < 6; i++) {
      sample.collect(i + ".txt", ["a".repeat(700), "needle", "b".repeat(200)], [{ line: 2 }]);
    }
    const previous = sample.lines;
    expect(previous).toHaveLength(12);
    expect(sample.truncated).toBe(false);
    sample.collect("last.txt", ["\u0001".repeat(760), "needle", "still fits"], [{ line: 2 }]);
    expect(sample.lines).toEqual([...previous, { file: "last.txt", line: 3, text: "still fits" }]);
    expect(sample.truncated).toBe(true);
  });

  it("preserves source ordering, merged neighbors and clipping flags when the sampled windows fit", async () => {
    for (const name of ["one", "two"]) {
      await write(name + ".txt", "header\nneedle one\n" + "🙂".repeat(230) + "\nneedle two\nfooter\n");
    }
    const args = { pattern: "needle", literal: true, contextLines: 3 };
    const original = await run("grep_search", args);
    const sampled = await run("grep_search", { ...args, maxResultsPerFile: 2 });
    expect(sampled.output).toEqual(original.output);
    const { context: lines } = sampled.output as { context: { line: number; text: string; truncated?: true }[] };
    expect(lines.map(row => row.line)).toEqual([1, 3, 5, 1, 3, 5]);
    expect(lines[1]).toMatchObject({ truncated: true, text: "🙂".repeat(192) });
  });
});

describe("grep_search same-file literal condition", () => {
  it.each([true, false])("checks the same scoped snapshot before sampling, literal=%s", async literal => {
    await write("src/excluded.ts", "needle private\n".repeat(20) + "modeXYZ");
    await write("src/only-marker.ts", "MODE.*\n");
    await write("src/selected.ts", "needle\r\nfirst\r\nneedle\r\n" + "// gap\n".repeat(20) + "MODE.*");
    await write("src/other.md", "needle\nmode.*");
    await write("outside.ts", "needle\nmode.*");
    const reads = vi.spyOn(sourceReader, "readIndexedSource");
    const args = { pattern: literal ? "needle" : "^need.e", path: "src", fileGlob: "*.ts", literal, fileContains: "mode.*" };
    const result = await run("grep_search", { ...args, contextLines: 1, maxResultsPerFile: 1 });
    expect(result.status).toBe("success");
    expect(reads).toHaveBeenCalledTimes(3);
    expect(result.output).toMatchObject({
      summary: { complete: false, scannedFiles: 3, filesMissingLiteral: 1, filesLimitedByPerFileCap: 1 },
      hits: [{ file: "src/selected.ts", line: 1, text: "needle" }],
      context: [{ file: "src/selected.ts", line: 2, text: "first" }],
    });
    const strict = await run("grep_search", { ...args, caseSensitive: true });
    expect(strict.output).toMatchObject({ summary: { complete: true, filesMissingLiteral: 3 }, hits: [] });
    const unfiltered = await run("grep_search", { ...args, fileContains: undefined });
    expect(Array.isArray(unfiltered.output)).toBe(true);
    expect(unfiltered.metadata).not.toHaveProperty("filesMissingLiteral");
  });

  it.each([true, false])("filters before ranking and path caps without counting the marker, literal=%s", async literal => {
    await write("a", "match\n".repeat(60));
    await write("b", "match\r\n[地区] 🌎\r\nmatch match\n");
    await write("c", "[地区] 🌎\nmatch\n");
    await write("d", "unrelated\n");
    const args = { pattern: literal ? "match" : "m.tch", fileContains: "[地区] 🌎", literal, caseSensitive: true };
    const ranked = await run("grep_search", { ...args, outputMode: "count", maxResults: 1 });
    expect(ranked.output).toMatchObject({
      summary: { complete: false, scanComplete: true, matchingLines: 3, matchingFiles: 2, filesMissingLiteral: 2 },
      counts: [{ file: "b", matchingLines: 2 }],
    });
    const paths = await run("grep_search", { ...args, outputMode: "files", maxResults: 2 });
    expect(paths.output).toMatchObject({ summary: { complete: true, filesMissingLiteral: 2 }, files: expect.arrayContaining(["b", "c"]) });
    expect(JSON.stringify(paths.output)).not.toContain("地区");
  });

  it("does not classify skipped or changed files as missing the literal", async () => {
    await write("binary", "match\0");
    await write("large", "x".repeat(512 * 1024 + 1));
    await write("changing", "scope\nmatch");
    const read = sourceReader.readIndexedSource;
    vi.spyOn(sourceReader, "readIndexedSource").mockImplementation((path, options) => {
      if (path === join(root, "changing")) throw new sourceReader.IndexedSourceError("SOURCE_CHANGED", "source changed");
      return read(path, options);
    });
    const result = await run("grep_search", { pattern: "match", fileContains: "scope", literal: true });
    expect(result.output).toMatchObject({ hits: [], summary: { complete: false, changedFiles: 1, skippedOversizedFiles: 1,
      skippedBinaryFiles: 1, filesMissingLiteral: 0 } });
  });

  it("keeps skipped binaries and capped matches from proving absence", async () => {
    await write("binary", "needle\0");
    await write("text", "needle\nneedle\n");
    const args = { pattern: "needle", fileContains: "needle", literal: true };
    const binary = await run("grep_search", { ...args, outputMode: "count", path: "binary" });
    expect(binary.output).toMatchObject({ counts: [], summary: { skippedBinaryFiles: 1, scanComplete: false,
      complete: false, filesMissingLiteral: 0 } });
    const limited = await run("grep_search", { ...args, path: "text", maxResults: 1 });
    expect(limited.output).toMatchObject({ hits: [{ line: 1 }], summary: { complete: false, limitReached: true } });
  });

  it("does not open files before schema, permission, scope or cancellation checks", async () => {
    await write("local.txt");
    const reads = vi.spyOn(sourceReader, "readIndexedSource");
    const args = { pattern: "needle", fileContains: "needle" };
    for (const fileContains of ["", "a".repeat(257), 1]) {
      expect((await run("grep_search", { ...args, fileContains })).status).toBe("failed");
    }
    expect((await run("grep_search", args, { ...context(), permissions: { rules: [], defaultEffect: "deny" } })).status).toBe("denied");
    expect((await run("grep_search", { ...args, path: outside })).status).toBe("denied");
    expect((await run("grep_search", args, { ...context(), signal: AbortSignal.abort() })).status).toBe("cancelled");
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("grep_search path exclusions", () => {
  it.each([true, false])("skips excluded files and whole subtrees before reading or sampling, literal=%s", async literal => {
    await write("pkg/src/generated/large.ts", "x".repeat(512 * 1024 + 1));
    await write("pkg/src/nested/generated/decoy.ts", "needle\n".repeat(20));
    await write("pkg/src/test.test.ts", "needle\n".repeat(20));
    await write("pkg/src/test.test.md");
    await write("pkg/src/generated-old/index.ts", "needle\nnext line\n");
    await write("pkg/src/other.ts", "missing marker");
    await write("pkg/src-old/entry.ts");
    const dirs = vi.spyOn(fs, "readdir");
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const args = { path: "pkg", fileGlob: "src/**/*.ts", pattern: literal ? "needle" : "^need.e",
      fileContains: "needle", literal, excludeGlobs: ["**\\generated\\**", "*.test.*", "*.test.ts"] };
    const result = await run("grep_search", { ...args, maxResultsPerFile: 1, contextLines: 1 });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({
      summary: { complete: true, scannedFiles: 2, excludedFiles: 1, excludedDirectories: 2, filesMissingLiteral: 1 },
      hits: [{ file: "pkg/src/generated-old/index.ts", line: 1 }],
      context: [{ file: "pkg/src/generated-old/index.ts", line: 2, text: "next line" }],
    });
    expect(files).toHaveBeenCalledTimes(2);
    expect(dirs.mock.calls.map(([dir]) => relative(root, String(dir)).split("\\").join("/")).sort())
      .toEqual(["pkg", "pkg/src", "pkg/src/generated-old", "pkg/src/nested"]);
  });

  it.each([true, false])("ranks only eligible files and preserves scan limits, literal=%s", async literal => {
    await write("pkg/mock.test.ts", "needle\n".repeat(50));
    await write("pkg/a.ts", "needle\nneedle\n");
    await write("pkg/b.ts");
    const args = { path: "pkg", pattern: "needle", literal, excludeGlobs: ["*.test.ts"] };
    const ranked = await run("grep_search", { ...args, outputMode: "count", maxResults: 1 });
    expect(ranked.output).toMatchObject({
      summary: { complete: false, scanComplete: true, excludedFiles: 1, matchingFiles: 2, matchingLines: 3 },
      counts: [{ file: "pkg/a.ts", matchingLines: 2 }],
    });
    const paths = await run("grep_search", { ...args, outputMode: "files", maxResults: 2 });
    expect(paths.output).toMatchObject({ summary: { complete: true, excludedFiles: 1 }, files: expect.arrayContaining(["pkg/a.ts", "pkg/b.ts"]) });
    const limited = await run("grep_search", { ...args, maxResults: 1 });
    expect(limited.output).toMatchObject({ summary: { complete: false, limitReached: true } });
  });

  it("anchors path exclusions to the selection and distinguishes files from directories", async () => {
    for (const file of ["pkg/one.ts", "pkg/lib/one.ts", "pkg/lib/other.ts", "pkg/lib/deep/one.ts"]) await write(file);
    const args = { path: "pkg", pattern: "needle", literal: true };
    const result = await run("grep_search", { ...args, excludeGlobs: ["./one.ts", "lib/??e.ts", "lib/deep/**", "lib"] });
    expect(result.output).toMatchObject({
      summary: { complete: true, excludedFiles: 2, excludedDirectories: 1, scannedFiles: 1 },
      hits: [{ file: "pkg/lib/other.ts" }],
    });
    const direct = { ...args, path: "pkg/lib/one.ts" };
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    const excluded = await run("grep_search", { ...direct, excludeGlobs: ["./one.ts"] });
    expect(excluded.output).toMatchObject({ hits: [], summary: { complete: true, excludedFiles: 1, scannedFiles: 0 } });
    expect(files).not.toHaveBeenCalled();
    const kept = await run("grep_search", { ...direct, excludeGlobs: ["lib/one.ts"] });
    expect(kept.output).toMatchObject({ hits: [{ file: "pkg/lib/one.ts" }], summary: { excludedFiles: 0 } });
    const legacy = await run("grep_search", direct);
    expect(Array.isArray(legacy.output)).toBe(true);
    expect(legacy.metadata).not.toHaveProperty("excludedFiles");
    expect(legacy.metadata).not.toHaveProperty("excludedDirectories");
  });

  it("keeps incomplete reads visible and checks scope, permission and cancellation before exclusion", async () => {
    await write("src/large.ts", "x".repeat(512 * 1024 + 1));
    const args = { path: "src", pattern: "needle", excludeGlobs: ["*.test.ts"] };
    const large = await run("grep_search", args);
    expect(large.output).toMatchObject({ hits: [], summary: { complete: false, skippedOversizedFiles: 1 } });
    const files = vi.spyOn(sourceReader, "readIndexedSource");
    for (const excludeGlobs of ["*.ts", [], [""], [1], ["a".repeat(257)], Array(9).fill("*.ts")]) {
      expect((await run("grep_search", { ...args, excludeGlobs })).status).toBe("failed");
    }
    const all = { ...args, excludeGlobs: ["**/*"] };
    expect((await run("grep_search", all, { ...context(), permissions: { rules: [], defaultEffect: "deny" } })).status).toBe("denied");
    expect((await run("grep_search", { ...all, path: outside })).status).toBe("denied");
    expect((await run("grep_search", all, { ...context(), signal: AbortSignal.abort() })).status).toBe("cancelled");
    expect(files).not.toHaveBeenCalled();
  });
});

it("keeps exclusions complementary to fileGlob when pruning nested directories", async () => {
  const paths = ["a.ts", "test/a.ts", "lib/test.ts", "lib/test/a.ts", "lib/test/nested/b.ts", "lib/test-old/c.ts"];
  for (const file of paths) await write("pkg/" + file);
  const args = { root, relPath: "pkg", literal: true, pattern: "needle", outputMode: "files" as const };
  for (const fileGlob of ["test/**", "./test/**", "**/test/**", "lib/t?st/**", "**/test/*.ts", "test", "**/*.ts", "*.ts"]) {
    const included = await grepFiles({ ...args, fileGlob });
    const remaining = await grepFiles({ ...args, excludeGlobs: [fileGlob] });
    expect(remaining.sort(), fileGlob).toEqual(paths.map(p => "pkg/" + p).filter(p => !included.includes(p)).sort());
  }
});
