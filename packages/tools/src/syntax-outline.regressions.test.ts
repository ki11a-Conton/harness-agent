import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { createProductionTools } from "./production-tools.js";
import * as syntaxParser from "./syntax-parser.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ar-outline-")); });
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); });
async function write(path: string, content: string) {
  const name = join(root, path);
  await mkdir(dirname(name), { recursive: true }); await writeFile(name, content);
}
function setup(definition = false, signal = new AbortController().signal, allow = true) {
  const registry = new ToolRegistry();
  for (const tool of createProductionTools({ networkMode: "deny", availableTools: () => registry.names(), localJsDefinition: definition })) registry.register(tool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }], defaultEffect: "deny" },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { timeoutMs: 10000, maxOutputBytes: 100000 } },
  };
  return {
    spec: registry.specs().find(tool => tool.name === "symbol_search")!,
    run: async (args: Record<string, unknown>) => {
      const id = newToolCallId();
      return orch.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
        call: { id, name: "symbol_search", args } }, ctx);
    },
  };
}
const outline = { mode: "outline", path: "src/lib.ts" };
const source = [
  'import { helper } from "./other";',
  '// function imaginary() {}',
  'export class Price {',
  '  quote() {',
  '    return helper("PRIVATE_BODY");',
  '  }',
  '}',
  'const a = 1, b = 2;',
].join("\r\n");

it.each([false, true])("exposes a compact single-file overview without a known name, local definition=%s", async enabled => {
  const { spec, run } = setup(enabled);
  expect(spec.inputSchema).toMatchObject({ type: "object", properties: { mode: { enum: expect.arrayContaining(["outline"]) } } });
  expect(spec.inputSchema.required ?? []).not.toContain("symbol");
  await write(outline.path, source);
  await write("src/other.ts", "export function unrelated() {}");
  const result = await run(outline);
  expect(result).toMatchObject({ status: "success", output: {
    mode: "outline", file: outline.path, language: "typescript", sha256: createHash("sha256").update(source).digest("hex"),
    semantic: false, filesIndexed: 1, complete: true, definitionsObserved: 4,
    hits: [
      { name: "Price", kind: "class_declaration", line: 3, column: 14, declarationRange: { startLine: 3, endLine: 7 } },
      { name: "quote", kind: "method_definition", line: 4, column: 3, declarationRange: { startLine: 4, endLine: 6 } },
      { name: "a", line: 8, column: 7 }, { name: "b", line: 8, column: 14 },
    ],
  } });
  expect(JSON.stringify(result.output)).not.toMatch(/imaginary|PRIVATE_BODY|helper|unrelated|"text":/);
  const named = await run({ mode: "syntax", path: outline.path, symbol: "quote" });
  expect(named.output).toMatchObject({ hits: [{ role: "definition", text: "quote() {" }] });
});

it.each([
  ["mod.py", "def compute():\n    return 1\n", "compute"],
  ["mod.go", "package demo\nfunc Rate() int { return 1 }\n", "Rate"],
  ["mod.rs", "pub fn calculate() -> i32 { 1 }\n", "calculate"],
  ["mod.js", "const 昵称 = '😀'; const extra = 1;", "昵称"],
])("uses the existing syntax parser for %s", async (path, body, name) => {
  await write(path, body);
  const result = await setup().run({ ...outline, path });
  expect(result.output).toMatchObject({ complete: true, hits: expect.arrayContaining([expect.objectContaining({ name })]) });
});

it("tracks display limits separately from the observed definition count and refreshes after same-size edits", async () => {
  await write(outline.path, "const a = 1; const b = 2;");
  const { run } = setup();
  const first = await run({ ...outline, maxResults: 1 });
  expect(first.output).toMatchObject({ complete: false, definitionsObserved: 2, limitReason: "max_results", hits: [{ name: "a" }] });
  await write(outline.path, "const x = 1; const y = 2;");
  const second = await run({ ...outline, maxResults: 2 });
  expect(second.output).toMatchObject({ complete: true, hits: [{ name: "x" }, { name: "y" }] });
  expect(second.output).not.toHaveProperty("limitReached");
  expect((first.output as { sha256: string }).sha256).not.toBe((second.output as { sha256: string }).sha256);
});

it("returns a bounded prefix of whole entries on byte overflow", async () => {
  await write(outline.path, Array.from({ length: 400 }, (_, i) => `const 定义${"甲".repeat(80)}${i} = 1;`).join("\n"));
  const result = await setup().run({ ...outline, maxResults: 500 });
  expect(result.output).toMatchObject({ complete: false, limitReached: true, limitReason: "output_bytes", definitionsObserved: 400 });
  const hits = (result.output as { hits: { line: number }[] }).hits;
  expect(hits.length).toBeGreaterThan(0);
  expect(hits.at(-1)?.line).toBe(hits.length);
  expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThanOrEqual(65536);
});

it.each([false, true])("rejects missing targets or conflicting selectors before parsing, definition=%s", async enabled => {
  await write(outline.path, source);
  const { run } = setup(enabled);
  const parse = vi.spyOn(syntaxParser, "withSyntaxTree");
  for (const args of [{}, { mode: "syntax" }, { mode: "lexical", path: outline.path }, { mode: "outline" }, { ...outline, path: " " },
    { ...outline, symbol: "Price" }, { ...outline, role: "definition" }, { ...outline, nameMatch: "exact" }, { ...outline, maxResults: 0 }]) {
    expect(await run(args)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  }
  expect(parse).not.toHaveBeenCalled();
});

it("distinguishes a parsed file without definitions from unavailable or incomplete evidence", async () => {
  await write("empty.ts", "// only a comment");
  await write("broken.ts", "function before() {}\nfunction bad(");
  await write("large.ts", "a".repeat(512 * 1024 + 1));
  await write("binary.js", "const nope = 0;\0");
  await write("notes.md", "function hidden() {}");
  const { run } = setup();
  expect((await run({ ...outline, path: "empty.ts" })).output).toMatchObject({ complete: true, filesIndexed: 1, hits: [] });
  const broken = await run({ ...outline, path: "broken.ts" });
  expect(broken.output).toMatchObject({ complete: false, filesIndexed: 1 });
  expect(JSON.stringify(broken.output)).not.toContain("declarationRange");
  for (const path of ["large.ts", "binary.js", "notes.md", "missing.ts"]) {
    expect((await run({ ...outline, path })).output).toMatchObject({ complete: false, filesIndexed: 0, hits: [] });
  }
});

it("does not widen a directory, follow aliases, index ignored paths, or parse on denial or cancellation", async () => {
  await write(outline.path, "export const privateItem = 3;");
  await write("ignored/file.ts", "const hidden = 42;");
  await write(".gitignore", "ignored/\n");
  await write("dist/output.js", "const ignored = true;");
  await symlink(join(root, "src"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  const parse = vi.spyOn(syntaxParser, "withSyntaxTree");
  const { run } = setup();
  for (const path of ["src", ".", "ignored/file.ts", "dist/output.js"]) {
    expect((await run({ ...outline, path })).output).toMatchObject({ filesIndexed: 0, complete: false, hits: [] });
  }
  for (const path of ["alias/lib.ts", "../outside.ts"]) {
    const result = await run({ ...outline, path });
    expect(JSON.stringify(result)).not.toContain("privateItem");
    if (result.status === "success") expect(result.output).toMatchObject({ complete: false, hits: [] });
  }
  expect(await setup(false, new AbortController().signal, false).run(outline)).toMatchObject({ status: "denied" });
  expect(await setup(false, AbortSignal.abort()).run(outline)).toMatchObject({ status: "cancelled" });
  expect(parse).not.toHaveBeenCalled();
});
