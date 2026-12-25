import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { createRepoMapTool, makeRepoMapResolver } from "./tools/repo-map-tool.js";

let root: string;
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ar-repo-map-only-"))); });
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); });

async function write(path: string, text: string) {
  const dest = join(root, path);
  await fs.mkdir(dirname(dest), { recursive: true }); await fs.writeFile(dest, text);
}
const query = { query: "Find `calculateTotal` declaration", queryPath: "src", maxCodeTokens: 512 };
const focused = { ...query, includeOverview: false };
const fixture = async () => {
  await write("src/live.ts", "export function calculateTotal(n: number) { return n * 10; }\n");
  await write("archive/noise.ts", "export function unrelated() { return 'unrelated-secret-value'; }\n");
  await write("archive/package.json", '{"name":"decoy-package","scripts":{"test":"unknown"}}');
};

function setup(signal = new AbortController().signal, allow = true) {
  const resolver = makeRepoMapResolver();
  const registry = new ToolRegistry(); registry.register(createRepoMapTool(resolver));
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }], defaultEffect: "deny" },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { timeoutMs: 10000, maxOutputBytes: 100000 } },
  };
  return { resolver, spec: registry.specs().find(s => s.name === "repo_map")!, ctx,
    run: async (args: Record<string, unknown>) => {
      const id = newToolCallId();
      return orch.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
        call: { id, name: "repo_map", args } }, ctx);
    },
  };
}

it("exposes the opt-in and returns only the scoped code graph without building a repository overview", async () => {
  await fixture();
  const { spec, run, resolver } = setup();
  expect(spec.inputSchema.properties).toHaveProperty("includeOverview");
  const overview = vi.spyOn(resolver, "resolve");
  const result = await run(focused);
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ overviewOmitted: true, relevantCode: {
    semantic: false, scope: "src", complete: true, filesIndexed: 1,
    files: [{ path: "src/live.ts", symbols: [{ name: "calculateTotal" }] }],
  } });
  expect(Object.keys(result.output as object).sort()).toEqual(["overviewOmitted", "relevantCode"]);
  expect(overview).not.toHaveBeenCalled(); expect(resolver.cache).toBeNull();
});

it("does not enumerate unrelated directories or disclose filenames/manifests when scope is already known", async () => {
  await fixture();
  const { run } = setup();
  const actual = fs.readdir.bind(fs);
  const spy = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
    if (String(args[0]).startsWith(join(root, "archive"))) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return actual(...args);
  }) as typeof fs.readdir);
  syncBuiltinESMExports();
  const result = await run(focused);
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ overviewOmitted: true, relevantCode: { complete: true, filesIndexed: 1 } });
  expect(spy.mock.calls.map(call => String(call[0]))).toEqual([join(root, "src")]);
  expect(JSON.stringify(result)).not.toMatch(/archive\/noise\.ts|decoy-package|unrelated-secret-value/);
});

it("preserves the original overview and graph by default and explicitly including the overview", async () => {
  await fixture();
  const { run, resolver } = setup();
  const old = await run(query);
  expect(old.output).toMatchObject({ fileCount: 3, complete: true, relevantCode: { scope: "src" }, packages: [{ name: "decoy-package" }] });
  expect(old.output).not.toHaveProperty("overviewOmitted");
  expect((await run({ ...query, includeOverview: true })).output).toEqual(old.output);
  const inventory = await run({});
  expect(inventory.output).toMatchObject({ fileCount: 3, complete: true });
  expect(inventory.output).not.toHaveProperty("relevantCode");
  expect(inventory.output).not.toHaveProperty("overviewOmitted");
  expect((await run({ includeOverview: true })).output).toEqual(inventory.output);
  const cache = resolver.cache, builds = cache!.stats.builds;
  // A real change outside the selected scope must neither validate nor rebuild
  // the dirty-in-practice whole-repository cache, nor change the scoped graph.
  await write("archive/noise.ts", "export function changedOutsideScope() {}");
  const resolve = vi.spyOn(resolver, "resolve");
  const only = await run(focused);
  expect(only.output).toMatchObject({ overviewOmitted: true, relevantCode: (old.output as { relevantCode: unknown }).relevantCode });
  expect(resolve).not.toHaveBeenCalled(); expect(resolver.cache).toBe(cache);
  expect(cache!.stats.builds).toBe(builds);
});

it("can omit the overview for the bounded root graph even without an explicit subtree", async () => {
  await fixture();
  const { run, resolver } = setup();
  const result = await run({ ...focused, queryPath: undefined });
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ overviewOmitted: true, relevantCode: { filesIndexed: 2, semantic: false } });
  expect(resolver.cache).toBeNull();
});

it("rejects missing query and overview-only knobs in query-only mode, before any reads", async () => {
  await fixture();
  const { run, resolver, ctx } = setup();
  const overview = vi.spyOn(resolver, "resolve");
  const spy = vi.spyOn(fs, "readdir"); syncBuiltinESMExports();
  const tool = createRepoMapTool(resolver);
  for (const input of [{ includeOverview: false }, { includeOverview: false, queryPath: "src" },
    { ...focused, maxFiles: 1 }, { ...focused, refresh: true }, { ...focused, refresh: false }]) {
    expect(await run(input)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
    // Internal typed callers must not silently run a different scan either.
    const result = await tool.execute(input, ctx);
    expect(result).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  }
  expect(overview).not.toHaveBeenCalled(); expect(spy).not.toHaveBeenCalled();
});

it("keeps narrow graph byte limits and scope/truncation markers", async () => {
  await fixture();
  const { run } = setup();
  const result = await run({ ...focused, query: "Find symbols " + "目标".repeat(100), maxCodeTokens: 128 });
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ overviewOmitted: true, relevantCode: { scope: "src", truncated: true } });
  const graph = (result.output as { relevantCode: unknown }).relevantCode;
  expect(Buffer.byteLength(JSON.stringify(graph))).toBeLessThanOrEqual(512);
  expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThanOrEqual(560);
});

it("does not widen unavailable/ignored/linked paths, or return a misleading global overview", async () => {
  await fixture();
  await write(".gitignore", "private/\n");
  await write("private/secret.ts", "export function hiddenSecret() {}\n");
  await fs.symlink(join(root, "private"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  const { run } = setup();
  for (const path of ["missing", "private", "alias", "../"]) {
    const result = await run({ ...focused, queryPath: path });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ overviewOmitted: true, relevantCode: { files: [], filesIndexed: 0 } });
    expect(result.output).not.toHaveProperty("files");
    expect(JSON.stringify(result.output)).not.toContain("hiddenSecret");
  }
});

it("retains denial and cancels before or during indexing without global enumeration", async () => {
  await fixture();
  const spy = vi.spyOn(fs, "readdir"); syncBuiltinESMExports();
  expect(await setup(new AbortController().signal, false).run(focused)).toMatchObject({ status: "denied" });
  expect(await setup(AbortSignal.abort()).run(focused)).toMatchObject({ status: "cancelled" });
  expect(spy).not.toHaveBeenCalled();
  const ac = new AbortController(), { run } = setup(ac.signal);
  // Capture a real readdir independently before swapping the spy's behavior.
  spy.mockRestore(); const original = fs.readdir.bind(fs);
  const cancel = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
    const entries = await original(...args); ac.abort(); return entries;
  }) as typeof fs.readdir);
  syncBuiltinESMExports();
  const result = await run(focused);
  expect(result.status).toBe("cancelled"); expect(result.output).toBeUndefined();
  expect(cancel.mock.calls.map(call => String(call[0]))).toEqual([join(root, "src")]);
});
