import fs from "node:fs/promises";
import type { Dir } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolOrchestrator } from "./orchestrator.js";
import { ToolRegistry } from "./registry.js";
import { searchFilesTool } from "./tools/search-files.js";
import { readFileTool } from "./tools/read-file.js";

let cwd: string, context: ToolExecutionContext, orchestrator: ToolOrchestrator;
beforeEach(async () => {
  cwd = await fs.mkdtemp(join(tmpdir(), "similar-files-"));
  await fs.mkdir(join(cwd, "src"));
  const registry = new ToolRegistry();
  registry.register(searchFilesTool);
  registry.register(readFileTool);
  orchestrator = new ToolOrchestrator({ registry, workspaceRoot: cwd });
  context = { cwd, agentId: newAgentId(), sessionId: newSessionId(), turnId: newTurnId(), signal: new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: "allow" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write" }, network: { mode: "deny" }, process: { maxOutputBytes: 64000 } } };
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(cwd, { recursive: true, force: true }); });

function call(name: string, args: Record<string, unknown>) {
  const id = newToolCallId();
  return orchestrator.execute({ id, sessionId: context.sessionId, agentId: context.agentId, turnId: context.turnId, call: { id, name, args } }, context);
}

it("offers a separate authorized search and leaves a missing versioned read failed", async () => {
  await fs.writeFile(join(cwd, "src", "format-user-profile.ts"), "secret source");
  const missing = "src/format-user-profiel.ts";
  const enumerate = vi.spyOn(fs, "opendir");
  const result = await call("read_file", { path: missing, versioned: true });
  expect(result.status).toBe("failed");
  expect(result.output).toBeUndefined();
  const args = { mode: "similar", path: "src", pattern: "format-user-profiel.ts" };
  expect(result.error?.message).toContain(JSON.stringify(args));
  expect(result.error?.message).not.toContain("format-user-profile.ts");
  expect(enumerate).not.toHaveBeenCalled();

  context.permissions = { defaultEffect: "deny", rules: [] };
  const blocked = await call("search_files", args);
  expect(blocked.status).toBe("denied");
  expect(enumerate).not.toHaveBeenCalled();
  context.permissions = { rules: [{ action: "read", resource: "file", effect: "allow" }] };
  const found = await call("search_files", args);
  expect(found.output).toEqual({ summary: { entriesScanned: 1, complete: true, limitReached: false }, hits: ["src/format-user-profile.ts"] });
  expect(JSON.stringify(found)).not.toContain("secret source");
  expect((await call("read_file", { path: "src/format-user-profile.ts", versioned: true })).output)
    .toMatchObject({ content: "secret source", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
});

it("ranks exact, case and typo candidates before alternatives, and reports only actual omissions", async () => {
  for (const name of ["catalog.md", "Catlogs.ts", "Catalog.ts", "catalogue.ts", "catalox.ts"]) {
    await fs.writeFile(join(cwd, "src", name), "");
  }
  await fs.mkdir(join(cwd, "src", "catalog"));
  await fs.writeFile(join(cwd, "src", "catalog", "catalog.ts"), "");
  const args = { mode: "similar", pattern: "catalog.ts", path: "src" };
  const lookup = async (maxResults: number) => (await call("search_files", { ...args, maxResults })).output;
  expect(await lookup(3)).toEqual({ summary: { entriesScanned: 6, complete: true, limitReached: false },
    hits: ["src/Catalog.ts", "src/catalox.ts", "src/catalog.md"] });
  expect(await lookup(2)).toEqual({ summary: { entriesScanned: 6, complete: false, limitReached: true },
    hits: ["src/Catalog.ts", "src/catalox.ts"] });
  expect((await call("search_files", { ...args, pattern: "Catalog.ts" })).output).toMatchObject({ hits: expect.arrayContaining(["src/Catalog.ts"]) });
  expect((await call("search_files", { ...args, pattern: "entirely-unrelated.md" })).output).toMatchObject({ hits: [] });
});

it.each([".", "..", "sub/file.ts", "sub\\file.ts", "x".repeat(513)])("rejects a non-basename before enumeration", async pattern => {
  const enumerate = vi.spyOn(fs, "opendir");
  expect((await call("search_files", { mode: "similar", path: "src", pattern })).error?.code).toBe("TOOL_SCHEMA_ERROR");
  expect(enumerate).not.toHaveBeenCalled();
});

it("bounds enumeration and distinguishes an exactly full scan from a partial one", async () => {
  for (const count of [4096, 4200]) {
    let consumed = 0, closed = false;
    const directory = (async function* () {
      try { for (let i = 0; i < count; i++) { consumed++; yield { name: "other", isFile: () => true }; } }
      finally { closed = true; }
    })();
    vi.spyOn(fs, "opendir").mockResolvedValueOnce(directory as unknown as Dir);
    const result = await call("search_files", { mode: "similar", path: "src", pattern: "missing.txt" });
    expect(result.output).toEqual({ hits: [], summary: { entriesScanned: 4096, complete: count === 4096, limitReached: false,
      ...(count > 4096 ? { entryLimitReached: true } : {}) } });
    expect(consumed).toBe(Math.min(count, 4097));
    expect(closed).toBe(true);
  }
});

it("names the directory tool and keeps ordinary glob and directory results distinct", async () => {
  const read = await call("read_file", { path: "src" });
  expect(read.status).toBe("failed");
  expect(read.error?.message).toContain("repo_tree");
  const legacy = await call("search_files", { pattern: "*.ts", path: "src" });
  expect(legacy.output).toEqual([]);
});

it("stops the directory scan on cancellation and releases the iterator", async () => {
  const abort = new AbortController();
  context.signal = abort.signal;
  let closed = false;
  const entries = (async function* () {
    try {
      yield { name: "correct.ts", isFile: () => true };
      abort.abort();
      yield { name: "wrong.ts", isFile: () => true };
    } finally { closed = true; }
  })();
  vi.spyOn(fs, "opendir").mockResolvedValueOnce(entries as unknown as Dir);
  const result = await call("search_files", { mode: "similar", path: "src", pattern: "corect.ts" });
  expect(result.status).toBe("cancelled");
  expect(result.output).toBeUndefined();
  expect(closed).toBe(true);
});
