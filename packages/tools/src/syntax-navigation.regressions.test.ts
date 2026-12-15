import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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

async function runSearch(symbol: string, path = ".", maxResults = 100, mode: "lexical" | "syntax" = "syntax") {
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal: new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: "allow" }] },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: {} },
  };
  const id = newToolCallId();
  return orch.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
    call: { id, name: "symbol_search", args: { symbol, path, mode, maxResults } } }, ctx);
}

async function search(symbol: string, path = ".", maxResults = 100, mode: "lexical" | "syntax" = "syntax") {
  const result = await runSearch(symbol, path, maxResults, mode);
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

it.each(["ts", "js"])("finds object shorthand references in .%s without matching strings or comments", async ext => {
  const file = `版面.${ext}`;
  const prefix = 'export const view = { icon: "🧭", ';
  await writeFile(join(root, file), [
    "const 方向 = 1;", prefix + "方向 };", 'const label = "方向"; // 方向',
  ].join("\n"));
  expect(await search("方向", file, 2)).toMatchObject({ complete: true, hits: [
    { line: 1, role: "definition" },
    { line: 2, role: "reference", column: prefix.length + 1 },
  ] });
  expect(await search("方向", file, 1)).toMatchObject({ complete: false, limitReason: "max_results" });
});

it.each(["ts", "js"])("finds private class members and their uses in .%s without confusing public names", async ext => {
  const file = "view." + ext;
  await writeFile(join(root, file), [
    "class View {",
    "  #state = source;",
    "  #render() { return this.#state; }",
    "  render = () => this.#render();",
    '  [source] = "#render"; // #state',
    "}",
  ].join("\n"));
  expect(await search("#render", file)).toMatchObject({ complete: true, hits: [
    { role: "definition", line: 3, column: 3 },
    { role: "reference", line: 4, column: 23 },
  ] });
  expect(await search("#state", file)).toMatchObject({ complete: true, hits: [
    { role: "definition", line: 2, column: 3 },
    { role: "reference", line: 3, column: 27 },
  ] });
  expect((await search("render", file)).hits).toMatchObject([{ role: "definition", line: 4 }]);
  expect((await search("source", file)).hits).toMatchObject([
    { role: "reference", line: 2 }, { role: "reference", line: 5 },
  ]);
});

it.each(["ts", "js"])("indexes only local bindings in nested .%s destructuring declarations", async ext => {
  const file = `z-library.${ext}`;
  await writeFile(join(root, file), [
    "export const { parse: resolveConfig, count, label = defaultLabel,",
    "  nested: { price: unitPrice = basePrice }, [key]: selected, ...rest } = source;",
    "let [first, , second = fallback, ...tail] = values;",
    "({ count } = next);",
  ].join("\n"));
  await writeFile(join(root, `a-caller.${ext}`), "import { resolveConfig } from './z-library.js';");
  const result = await search("resolveConfig", ".", 1);
  expect(result.hits).toMatchObject([{ file, role: "definition", kind: "variable_declarator", line: 1 }]);
  const index = await buildSyntaxIndex(root, file);
  expect(index.complete).toBe(true);
  const tags = index.files[0]!.tags;
  expect(tags.filter(tag => tag.role === "definition").map(tag => tag.name))
    .toEqual(["resolveConfig", "count", "label", "unitPrice", "selected", "rest", "first", "second", "tail"]);
  expect(tags.filter(tag => tag.role === "reference").map(tag => tag.name))
    .toEqual(["parse", "defaultLabel", "nested", "price", "basePrice", "key", "source", "fallback", "values", "count", "next"]);
});

it("indexes Python unpacking targets but not the receivers or keys of member writes", async () => {
  await writeFile(join(root, "a_main.py"), "from prices import gross\nprint(gross)\n");
  await writeFile(join(root, "prices.py"), [
    "net, (gross, tax) = get_prices()",
    "[first, *remaining] = values",
    "invoice.total, by_id[code] = pair",
  ].join("\n"));
  expect((await search("gross", ".", 1)).hits).toMatchObject([
    { file: "prices.py", role: "definition", kind: "assignment", line: 1 },
  ]);
  const index = await buildSyntaxIndex(root, "prices.py");
  expect(index.complete).toBe(true);
  expect(index.files[0]!.tags.filter(tag => tag.role === "definition").map(tag => tag.name))
    .toEqual(["net", "gross", "tax", "first", "remaining"]);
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

it.skipIf(process.platform === "win32").each(["lexical", "syntax"] as const)(
  "%s hits round-trip to their original file when a POSIX basename contains a backslash", async mode => {
    const nested = "release/rates.ts", literal = "release\\rates.ts";
    await mkdir(join(root, "release"));
    await writeFile(join(root, nested), "export const NestedRate = 1;\n");
    await writeFile(join(root, literal), "export const LiteralRate = 2;\n");
    for (const [name, file] of [["LiteralRate", literal], ["NestedRate", nested]] as const) {
      for (const scope of file === nested ? [".", file] : ["."]) {
        const hits = (await search(name, scope, 100, mode)).hits;
        expect(hits.map(hit => hit.file)).toEqual([file]);
        expect(await readFile(join(root, hits[0]!.file), "utf8")).toContain(name);
      }
    }
    expect((await runSearch("LiteralRate", literal, 100, mode)).status).toBe("denied");
  },
);

it.skipIf(process.platform === "win32")("applies directory ignore rules to native path components", async () => {
  const literal = "release\\rates.ts";
  await mkdir(join(root, "release"));
  await writeFile(join(root, ".gitignore"), "/release/rates.ts\n");
  const body = "export const Widget = 1;";
  await writeFile(join(root, "release/rates.ts"), body);
  await writeFile(join(root, literal), body);
  expect((await search("Widget")).hits.map(hit => hit.file)).toEqual([literal]);
  expect((await search("Widget", "release/rates.ts")).hits).toEqual([]);
});

it("locates a multiline Go method at the line containing its name in both search modes", async () => {
  const body = "package rates\r\ntype Rates struct{}\r\nfunc (\r\n  r Rates,\r\n) Quote() int { return 1 }\r\n";
  await writeFile(join(root, "rates.go"), body);
  for (const mode of ["lexical", "syntax"] as const) {
    const result = await search("Quote", "rates.go", 100, mode);
    expect(result.hits.map(hit => hit.line)).toEqual([5]);
    expect(body.split("\r\n")[result.hits[0]!.line - 1]).toContain("Quote");
  }
});

it("keeps the requested name visible when a fallback declaration exceeds the excerpt budget", async () => {
  const body = "package rates\ntype Rates struct{}\nfunc (r " + " ".repeat(2500) + "Rates) Price() int { return 1 }\n";
  await writeFile(join(root, "rates.go"), body);
  const { hits } = await search("Price", "rates.go", 100, "lexical");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ line: 3, truncated: true });
  expect(hits[0]!.text).toContain("Price");
  expect(hits[0]!.text.length).toBeLessThanOrEqual(2000);
});

it.each([
  ["view.cjs", "function render() {\r\n  return '🧭';\r\n}\r\nrender();", 1, 1, 3],
  ["view.ts", "class View {\n  render() {\n    return 1;\n  }\n}\nnew View().render();", 2, 2, 4],
  ["view.py", "@cache\ndef render():\n    return 1\n\nrender()", 2, 2, 3],
  ["view.go", "package main\ntype View struct{}\nfunc (\n  v View,\n) render() int {\n  return 1\n}\nfunc main() { View{}.render() }", 3, 5, 7],
  ["view.rs", "pub fn render() -> i32 {\n    1\n}\nfn main() { render(); }", 1, 1, 3],
] as const)("distinguishes a multiline declaration from the identifier and calls in %s", async (file, body, startLine, line, endLine) => {
  await writeFile(join(root, file), body);
  const result = await search("render", file);
  expect(result.complete).toBe(true);
  expect(result.hits).toMatchObject([
    { role: "definition", line, endLine: line, declarationRange: { startLine, endLine } },
    { role: "reference" },
  ]);
  expect(result.hits[1]).not.toHaveProperty("declarationRange");
  expect((await search("render", file, 1)).hits[0]).toEqual(result.hits[0]);
});

it("does not invent ranges for malformed trees, one-liners or indirect bindings", async () => {
  await writeFile(join(root, "bad.ts"), "function render() {\n  return 1;\n");
  await writeFile(join(root, "other.ts"), "function render() {}\nconst {\n  item\n} = source;");
  const result = await search("render");
  expect(result.complete).toBe(false);
  expect(result.hits).toHaveLength(2);
  for (const hit of result.hits) expect(hit).not.toHaveProperty("declarationRange");
  const unpacked = await search("item", "other.ts");
  expect(unpacked.hits).toMatchObject([{ role: "definition" }]);
  expect(unpacked.hits[0]).not.toHaveProperty("declarationRange");
});

it("isolates range hints from cache mutations and same-path source changes", async () => {
  const file = join(root, "view.ts");
  await writeFile(file, "function render() {\n  return 1;\n}");
  const first = (await search("render")).hits[0]!;
  expect(first).toHaveProperty("declarationRange");
  first.declarationRange!.endLine = 90;
  expect((await search("render")).hits[0]).toMatchObject({ declarationRange: { endLine: 3 } });
  await writeFile(file, "function render() {\n\n  return 1;\n}");
  const updated = (await search("render")).hits[0]!;
  expect(updated).toMatchObject({ declarationRange: { endLine: 4 } });
  expect(updated.sha256).not.toBe(first.sha256);
  expect((await search("render", "view.ts", 1, "lexical")).hits[0]).not.toHaveProperty("declarationRange");
});

it("never displaces syntax hits for optional ranges in the 64 KiB budget", async () => {
  const body = "function render() {\n  return 1;\n}\n";
  await writeFile(join(root, "many.js"), body.repeat(270));
  const result = await search("render", "many.js", 500);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(64 * 1024);
  expect(result.complete).toBe(true);
  expect(result.hits).toHaveLength(270);
  await writeFile(join(root, "many.js"), body.repeat(500));
  const limited = await search("render", "many.js", 500);
  expect(Buffer.byteLength(JSON.stringify(limited))).toBeLessThanOrEqual(64 * 1024);
  expect(limited).toMatchObject({ complete: false, limitReason: "output_bytes" });
  expect(limited.hits.length).toBeGreaterThanOrEqual(270);
});
