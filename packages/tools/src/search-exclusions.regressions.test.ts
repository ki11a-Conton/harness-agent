import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { searchFilesTool } from "./tools/search-files.js";

let root: string;
let outside: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "ar-search-exclusion-"));
  outside = await fs.mkdtemp(join(tmpdir(), "ar-search-exclusion-outside-"));
  for (const file of ["src/00-generated/bare.ts", "src/01-test.test.ts", "src/02-src/main.ts",
    "src/02-src/keep.test.ts/child.ts", "src/02-src/nested/生成.ts", "src/extra.js", "outside.ts"]) {
    const abs = join(root, file);
    await fs.mkdir(dirname(abs), { recursive: true });
    await fs.writeFile(abs, "text");
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await Promise.all([fs.rm(root, { recursive: true, force: true }), fs.rm(outside, { recursive: true, force: true })]);
});

async function invoke(args: Record<string, unknown>, signal = new AbortController().signal, allow = true) {
  const registry = new ToolRegistry();
  registry.register(searchFilesTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), agentId: newAgentId(), turnId: newTurnId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write" }, network: { mode: "deny" }, process: { maxOutputBytes: 100000 } },
  };
  syncBuiltinESMExports();
  const id = newToolCallId();
  return orch.execute({ id, sessionId: ctx.sessionId, agentId: ctx.agentId, turnId: ctx.turnId,
    call: { id, name: "search_files", args } }, ctx);
}

describe("search_files opt-in exclusions", () => {
  it("filters before the result budget and never lists a fully excluded subtree", async () => {
    const actual = fs.readdir.bind(fs);
    const reads = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "src", "00-generated")) throw Object.assign(new Error("not reachable"), { code: "EACCES" });
      return actual(...args);
    }) as typeof fs.readdir);
    const result = await invoke({ path: "src", pattern: "*.ts", excludeGlobs: ["**/00-generated/**", "*.test.ts"], maxResults: 3 });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: true, limitReached: false, excludedDirectories: 1, excludedFiles: 1 } });
    expect((result.output as { hits: string[] }).hits.sort())
      .toEqual(["src/02-src/keep.test.ts/child.ts", "src/02-src/main.ts", "src/02-src/nested/生成.ts"].sort());
    expect(reads.mock.calls.map(([path]) => String(path))).not.toContain(join(root, "src", "00-generated"));
  });

  it.each(["./02-src/nested/**", ".\\02-src\\nested\\**"])("anchors rules to the selected directory: %s", async exclude => {
    const result = await invoke({ path: "src", pattern: "./**/*.ts", excludeGlobs: [exclude, "extra.js"], includeSummary: false });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: true, limitReached: false, excludedFiles: 0, excludedDirectories: 1 },
      hits: expect.arrayContaining(["src/00-generated/bare.ts", "src/01-test.test.ts"]) });
    const hits = (result.output as { hits: string[] }).hits;
    expect(hits).toHaveLength(4);
    expect(hits).not.toContain("src/02-src/nested/生成.ts");
    expect(hits).not.toContain("outside.ts");
  });

  it("reports truncation of eligible matches, not excluded matches", async () => {
    const result = await invoke({ path: "src", pattern: "*.ts", maxResults: 1, excludeGlobs: ["**/00-generated/**", "*.test.ts"] });
    expect(result.output).toMatchObject({ summary: { complete: false, limitReached: true },
      hits: expect.arrayContaining([expect.stringMatching(/^src\/02-src\//u)]) });
    expect((result.output as { hits: string[] }).hits).toHaveLength(1);
  });

  it("can report a complete empty filtered scope, and preserves the default shape", async () => {
    expect((await invoke({ path: "src", pattern: "bare.ts" })).output).toEqual(["src/00-generated/bare.ts"]);
    expect((await invoke({ path: "src", pattern: "bare.ts", excludeGlobs: ["bare.ts"] })).output)
      .toEqual({ summary: { complete: true, limitReached: false, excludedFiles: 1, excludedDirectories: 0 }, hits: [] });
  });

  it.each([[[]], [[""]], [["x".repeat(257)]], [Array(9).fill("x")], ["foo"]])("rejects malformed exclusions %j without enumeration", async excludeGlobs => {
    const reads = vi.spyOn(fs, "readdir");
    const result = await invoke({ pattern: "*", excludeGlobs });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
    expect(reads).not.toHaveBeenCalled();
  });

  it.each(["similar", "fuzzy"] as const)("rejects filters in %s mode before enumeration", async mode => {
    const args = { path: "src", pattern: "main.ts", mode, excludeGlobs: ["*.ts"] };
    expect(searchFilesTool.inputSchema.safeParse(args).success).toBe(false);
    const reads = vi.spyOn(fs, "readdir");
    const opens = vi.spyOn(fs, "opendir");
    const result = await invoke(args);
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
    expect(reads).not.toHaveBeenCalled();
    expect(opens).not.toHaveBeenCalled();
  });

  it("retains sandbox scope, permission and cancel gates", async () => {
    const args = { pattern: "*.ts", path: "src", excludeGlobs: ["*.test.ts"] };
    const reads = vi.spyOn(fs, "readdir");
    expect((await invoke(args, undefined, false)).status).toBe("denied");
    const ac = new AbortController(); ac.abort();
    expect((await invoke(args, ac.signal)).status).toBe("cancelled");
    expect((await invoke({ ...args, path: outside })).status).toBe("denied");
    expect(reads).not.toHaveBeenCalled();
  });

  it("does not list linked children even when filters are supplied", async () => {
    await fs.writeFile(join(outside, "secret.ts"), "outside");
    await fs.symlink(outside, join(root, "src", "alias"), process.platform === "win32" ? "junction" : "dir");
    const reads = vi.spyOn(fs, "readdir");
    const result = await invoke({ path: "src", pattern: "*.ts", excludeGlobs: ["*.test.ts"] });
    expect(result.status).toBe("success");
    expect((result.output as { hits: string[] }).hits).not.toContain("src/alias/secret.ts");
    expect(reads.mock.calls.map(([path]) => String(path))).not.toContain(join(root, "src", "alias"));
  });
});
