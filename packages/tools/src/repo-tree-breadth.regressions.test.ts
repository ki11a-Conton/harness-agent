import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { repoTreeTool } from "./tools/navigation-tools.js";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "ar-tree-breadth-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

function setup(signal = new AbortController().signal, allow = true) {
  const registry = new ToolRegistry(); registry.register(repoTreeTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const context: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write" }, network: { mode: "deny" }, process: { timeoutMs: 2000, maxOutputBytes: 100000 } },
  };
  return async (args: Record<string, unknown>) => {
    const id = newToolCallId();
    return orch.execute({ id, sessionId: context.sessionId, turnId: context.turnId,
      agentId: context.agentId, call: { id, name: "repo_tree", args } }, context);
  };
}

async function file(path: string) {
  await fs.mkdir(dirname(join(root, path)), { recursive: true });
  await fs.writeFile(join(root, path), "contents must never appear in tree");
}
const scoped = { path: "services", depthBase: "scope", depth: 3, maxEntries: 4, includeSummary: true };
const breadth = { traversal: "breadth-first" };
const paths = (result: { output?: unknown }): string[] => (result.output as { entries: Array<{ path: string }> }).entries.map(entry => entry.path);

describe("repo_tree shallow-first bounded orientation", () => {
  it("reaches later shallow siblings before exhausting the cap in a deep first subtree", async () => {
    for (const name of ["a", "b", "c"]) await file("services/00-archive/copies/" + name + ".cjs");
    await file("services/10-live/quote.cjs");
    // Native listings need not use lexical order (especially across filesystems).
    // Fix the legacy fixture's encounter order, then reverse it for the new
    // traversal to demonstrate its deterministic tie-breaking.
    const actual = fs.readdir.bind(fs);
    let descending = false;
    const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      const entries = await actual(...args);
      return entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)) * (descending ? -1 : 1));
    }) as typeof fs.readdir);
    const invoke = setup();
    const legacy = await invoke(scoped);
    expect(legacy.status).toBe("success");
    expect(paths(legacy)).not.toContain("services/10-live/quote.cjs");
    descending = true;
    readdir.mockClear();
    const result = await invoke({ ...scoped, ...breadth });
    expect(result.status).toBe("success");
    expect(paths(result)).toEqual(["services/00-archive", "services/00-archive/copies", "services/10-live", "services/10-live/quote.cjs"]);
    expect(result.output).toMatchObject({ summary: { complete: false, limitReached: true } });
    expect(readdir.mock.calls.map(call => String(call[0]))).toEqual([
      join(root, "services"), join(root, "services", "00-archive"), join(root, "services", "10-live"),
    ]);
    expect(JSON.stringify(result.output)).not.toContain("contents must never appear");
  });

  it("includes completeness diagnostics even without includeSummary", async () => {
    await file("a/file.ts");
    const result = await setup()({ ...breadth, maxEntries: 1 });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: false, limitReached: true },
      entries: [{ path: "a", type: "dir", depth: 1 }] });
  });

  it("keeps legacy/default/explicit depth-first array and capped semantics", async () => {
    await file("a/a.ts"); await file("z/z.ts");
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) =>
      (await actual(...args)).sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))) as typeof fs.readdir);
    const invoke = setup();
    const result = await invoke({ maxEntries: 2 });
    expect(result.output).toEqual([
      { path: "a", type: "dir", depth: 1 }, { path: "a/a.ts", type: "file", depth: 2 },
    ]);
    expect((await invoke({ maxEntries: 2, traversal: "depth-first" })).output).toEqual(result.output);
  });

  it("returns the same complete tree in both traversals when the cap/depth do not bind", async () => {
    await file("services/a/a.ts"); await file("services/z/z.ts");
    const invoke = setup();
    const args = { path: "services", depthBase: "scope", depth: 3, maxEntries: 10, includeSummary: true };
    const result = await invoke({ ...args, ...breadth });
    expect(result.output).toEqual((await invoke(args)).output);
    expect(result.output).toMatchObject({ summary: { complete: true } });
  });

  it("respects scoped and workspace-relative depth and does not list at the boundary", async () => {
    await file("services/live/nested/file.ts");
    const list = vi.spyOn(fs, "readdir");
    const invoke = setup();
    const result = await invoke({ ...breadth, path: "services", depthBase: "scope", depth: 1 });
    expect(result.output).toMatchObject({ summary: { complete: false, depthLimitReached: true },
      entries: [{ path: "services/live", type: "dir", depth: 2 }] });
    expect(list.mock.calls.map(call => String(call[0]))).toEqual([join(root, "services")]);
    const workspace = await invoke({ ...breadth, path: "services/live", depth: 3, maxEntries: 10 });
    expect(workspace.output).toMatchObject({ summary: { complete: false, depthLimitReached: true },
      entries: [{ path: "services", type: "dir", depth: 1 }, { path: "services/live", type: "dir", depth: 2 },
        { path: "services/live/nested", type: "dir", depth: 3 }] });
  });

  it("reports unreadable queued siblings and keeps readable paths", async () => {
    await file("a/a.ts"); await file("z/z.ts");
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "a")) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      return actual(...args);
    }) as typeof fs.readdir);
    const result = await setup()(breadth);
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: false, unreadableDirectories: 1 } });
    expect(paths(result)).toContain("z/z.ts");
  });

  it("skips ignored dirs and symbolic links without listing contents", async () => {
    await file("node_modules/never.ts"); await file("z/visible.ts");
    await fs.symlink(join(root, "node_modules"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    const result = await setup()(breadth);
    expect(result.status).toBe("success");
    expect(paths(result)).toEqual(["z", "z/visible.ts"]);
  });

  it("revalidates a queued directory that was replaced with a symlink before enumeration", async () => {
    await file("a/file.ts"); await file("z/file.ts");
    await file("node_modules/secret.ts");
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      const entries = await actual(...args);
      if (String(args[0]) === root) {
        await fs.rm(join(root, "a"), { recursive: true });
        await fs.symlink(join(root, "node_modules"), join(root, "a"), process.platform === "win32" ? "junction" : "dir");
      }
      return entries;
    }) as typeof fs.readdir);
    const result = await setup()(breadth);
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: false, unreadableDirectories: 1 } });
    expect(paths(result)).not.toContain("a/secret.ts");
    expect(paths(result)).toContain("z/file.ts");
  });

  it("rejects unknown traversal mode rather than silently running a different search", async () => {
    const list = vi.spyOn(fs, "readdir");
    expect((await setup()({ traversal: "random" })).status).toBe("failed");
    expect(list).not.toHaveBeenCalled();
  });

  it("retains denial, unavailable scope and cancellation before and between enumeration", async () => {
    await file("a/a.ts"); await file("z/z.ts");
    const denied = await setup(new AbortController().signal, false)(breadth);
    expect(denied.status).toBe("denied");
    const deniedOutside = await setup()({ ...breadth, path: ".." });
    expect(deniedOutside.status).not.toBe("success");
    const missing = await setup()({ ...breadth, path: "missing" });
    expect(missing.output).toMatchObject({ summary: { complete: false, unavailableScope: true }, entries: [] });
    const ac = new AbortController();
    const actual = fs.readdir.bind(fs);
    const spy = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      const entries = await actual(...args); ac.abort(); return entries;
    }) as typeof fs.readdir);
    const cancelled = await setup(ac.signal)(breadth);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.output).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
