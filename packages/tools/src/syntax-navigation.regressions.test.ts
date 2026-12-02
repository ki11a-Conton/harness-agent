import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolOrchestrator } from "./orchestrator.js";
import { ToolRegistry } from "./registry.js";
import { buildSyntaxIndex } from "./syntax-index.js";
import { symbolSearchTool, type SymbolSearchToolOutput } from "./tools/navigation-tools.js";

let root: string;
let orch: ToolOrchestrator;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harness-syntax-nav-"));
  const registry = new ToolRegistry();
  registry.register(symbolSearchTool);
  orch = new ToolOrchestrator({ registry, workspaceRoot: root });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
});

async function search(symbol: string, path = ".", maxResults = 100) {
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal: new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: "allow" }] },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: {} },
  };
  const id = newToolCallId();
  const result = await orch.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
    call: { id, name: "symbol_search", args: { symbol, path, mode: "syntax", maxResults } } }, ctx);
  expect(result.status).toBe("success");
  return result.output as SymbolSearchToolOutput;
}

it("uses the same ignore rules for root, selected directory and selected file", async () => {
  await mkdir(join(root, "build-data", "src"), { recursive: true });
  await mkdir(join(root, "included"));
  await writeFile(join(root, ".gitignore"), "build-data/\n*.generated.ts\n");
  await writeFile(join(root, "build-data", ".gitignore"), "!src/\n!src/view.ts\n");
  await writeFile(join(root, "included", ".gitignore"), "!keep.generated.ts\n");
  await writeFile(join(root, "build-data", "src", "view.ts"), "export const Widget = 1;");
  await writeFile(join(root, "included", "keep.generated.ts"), "export const Widget = 2;");
  for (const scope of [".", "included", "included/keep.generated.ts"]) {
    const res = await search("Widget", scope);
    expect(res.hits.map(hit => hit.file)).toEqual(["included/keep.generated.ts"]);
  }
  for (const scope of ["build-data", "build-data/src", "build-data/src/view.ts"]) {
    expect(await search("Widget", scope)).toMatchObject({ complete: true, filesIndexed: 0, hits: [] });
  }
});

it("keeps a tail definition visible at its original UTF-16 column with a whole-character excerpt", async () => {
  const prefix = 'const caption = "' + "🙂".repeat(260) + '"; export function ';
  const name = "renderWidget";
  await writeFile(join(root, "view.ts"), prefix + name + '() { return "' + "🙂".repeat(260) + '"; }');
  const { hits } = await search(name, "view.ts");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ column: prefix.length + 1, line: 1, role: "definition", truncated: true });
  expect(hits[0]!.text).toContain(name);
  expect(hits[0]!.text.length).toBeLessThanOrEqual(240);
  expect(hits[0]!.text).not.toMatch(/[\uD800-\uDFFF]/u);
});

it("distinguishes a complete result exactly at the cap from proven omitted symbol hits", async () => {
  const path = join(root, "entry.ts");
  await writeFile(path, "export const Widget = 1;");
  const exact = await search("Widget", "entry.ts", 1);
  expect(exact.hits).toHaveLength(1);
  expect(exact.complete).toBe(true);
  expect(exact.limitReached).not.toBe(true);
  await writeFile(path, "export const Widget = 1; console.log(Widget);");
  expect(await search("Widget", "entry.ts", 1)).toMatchObject({ complete: false, limitReached: true, limitReason: "max_results" });
});

it("keeps parsed cache entries independent of the caller's mutable syntax index", async () => {
  const text = "export const Widget = 1;";
  await writeFile(join(root, "a.ts"), text);
  await writeFile(join(root, "b.ts"), text);
  const index = await buildSyntaxIndex(root);
  const [first, second] = index.files;
  first!.tags[0]!.name = "changedByCaller";
  first!.tags.pop();
  expect(second!.tags.map(tag => tag.name)).toContain("Widget");
  expect((await search("Widget")).hits.map(hit => hit.file)).toEqual(["a.ts", "b.ts"]);
  expect((await search("changedByCaller")).hits).toEqual([]);
});

it("recognizes each name of Go var and const declarations, with values still classified as references", async () => {
  await writeFile(join(root, "names.go"), "package names\nvar First, Second = 1, 2\nconst Third, Fourth = First, Second\n");
  const index = await buildSyntaxIndex(root);
  expect(index.files[0]!.tags.filter(tag => tag.role === "definition").map(tag => tag.name))
    .toEqual(["First", "Second", "Third", "Fourth"]);
  expect(index.files[0]!.tags.filter(tag => tag.role === "reference").map(tag => tag.name))
    .toEqual(["First", "Second"]);
});

it("retries a failed grammar load on a later ordinary tool invocation", async () => {
  const { Language } = createRequire(import.meta.url)("@vscode/tree-sitter-wasm") as typeof import("@vscode/tree-sitter-wasm");
  const load = vi.spyOn(Language, "load").mockRejectedValueOnce(new Error("temporary grammar load failure"));
  await writeFile(join(root, "view.rs"), "pub fn draw_widget() {}\n");
  expect(await search("draw_widget")).toMatchObject({ complete: false, hits: [] });
  const retry = await search("draw_widget");
  expect(retry.complete).toBe(true);
  expect(retry.hits).toContainEqual(expect.objectContaining({ name: "draw_widget", role: "definition" }));
  expect(load).toHaveBeenCalledTimes(2);
});

it("preserves cancellation when the requested syntax scope does not exist", async () => {
  const signal = AbortSignal.abort(new Error("navigation cancelled"));
  await expect(buildSyntaxIndex(root, "missing.ts", signal)).rejects.toBe(signal.reason);
});

it("indexes children of a re-included directory and keeps ancestor file exclusions and sibling scopes independent", async () => {
  await writeFile(join(root, ".gitignore"), "src/gen/*\n*.generated.ts\n");
  await mkdir(join(root, "src", "gen", "keep"), { recursive: true });
  await mkdir(join(root, "src", "gen", "omit"), { recursive: true });
  await writeFile(join(root, "src", ".gitignore"), "!gen/keep/\n");
  for (const name of ["keep/view.ts", "keep/skip.generated.ts", "omit/view.ts"]) {
    await writeFile(join(root, "src", "gen", name), "export const Widget = 1;");
  }
  for (const scope of [".", "src", "src/gen/keep", "src/gen/keep/view.ts"]) {
    expect((await search("Widget", scope)).hits.map(hit => hit.file)).toEqual(["src/gen/keep/view.ts"]);
  }
  for (const scope of ["src/gen/omit", "src/gen/omit/view.ts", "src/gen/keep/skip.generated.ts"]) {
    expect((await search("Widget", scope)).hits).toHaveLength(0);
  }
});
