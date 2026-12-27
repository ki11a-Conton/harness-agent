import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ApprovalResolver, type PermissionEngine, type ToolExecutionContext } from "@ar/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as reader from "./indexed-source-reader.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { createProductionTools } from "./production-tools.js";
import { ToolRegistry } from "./registry.js";

let root: string;
beforeEach(async () => {
  root = join(await realpath(await mkdtemp(join(tmpdir(), "ar-js-definition-"))), "work");
  await mkdir(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dirname(root), { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
});

async function write(file: string, source: string | Buffer) {
  const dest = join(root, file);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, source);
}
function production(localJsDefinition?: boolean) {
  const registry = new ToolRegistry();
  const tools = createProductionTools({
    networkMode: "deny", availableTools: () => registry.names(),
    ...(localJsDefinition !== undefined ? { localJsDefinition } : {}),
  });
  for (const tool of tools) registry.register(tool);
  return registry;
}

const call = { mode: "definition", path: "caller.ts", symbol: "solve", line: 2, column: 1 };
const leaf = "export function solve() { return 42; }\n";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const unresolved = { status: "success", output: { status: "unresolved", semantic: false } };
function run(args: Record<string, unknown> = call, options: {
  registry?: ToolRegistry; approval?: ApprovalResolver; permission?: PermissionEngine; permissions?: ToolExecutionContext["permissions"]; signal?: AbortSignal;
} = {}) {
  const orch = new ToolOrchestrator({ registry: options.registry ?? production(true), workspaceRoot: root, approval: options.approval, permission: options.permission });
  const ctx: ToolExecutionContext = {
    cwd: root, agentId: newAgentId(), sessionId: newSessionId(), turnId: newTurnId(),
    signal: options.signal ?? new AbortController().signal,
    permissions: options.permissions ?? { rules: [{ action: "read", resource: "file", effect: "allow" }], defaultEffect: "deny" },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { timeoutMs: 10000 } },
  };
  const id = newToolCallId();
  return orch.execute({ id, agentId: ctx.agentId, sessionId: ctx.sessionId, turnId: ctx.turnId,
    call: { id, name: "symbol_search", args } }, ctx);
}

it("requires opt-in both in the provider schema and at dispatch, without changing lexical or syntax search", async () => {
  const off = production(), on = production(true);
  const spec = (registry: ToolRegistry) => registry.specs().find(tool => tool.name === "symbol_search")!;
  expect(spec(off)).toEqual(spec(production(false)));
  expect(on.get("symbol_search")?.metadata).toMatchObject({ sideEffect: false, network: false, process: false });
  expect(spec(off).inputSchema.properties).toMatchObject({ mode: { enum: ["lexical", "syntax", "outline"] } });
  expect(spec(on).inputSchema.properties).toMatchObject({ mode: { enum: expect.arrayContaining(["definition"]) }, line: {}, column: {} });
  expect(await run(call, { registry: off })).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  await write("source.ts", leaf);
  for (const mode of ["lexical", "syntax"]) {
    const args = { mode, path: "source.ts", symbol: "solve" };
    const legacy = await run(args, { registry: off });
    expect(legacy).toMatchObject({ status: "success", output: { hits: [{ file: "source.ts" }] } });
    expect((await run(args, { registry: on })).output).toEqual(legacy.output);
  }
});

it("rejects incomplete positions and mixed search modes before reading any files", async () => {
  const reads = vi.spyOn(reader, "readIndexedSource");
  for (const overrides of [{ path: undefined }, { column: undefined }, { line: 0 }, { column: 1.5 }, { maxResults: 1 }, { mode: "syntax" }]) {
    expect(await run({ ...call, ...overrides })).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  }
  expect(reads).not.toHaveBeenCalled();
});

it("locates all ten TS call sites from the existing frozen retrieval corpus", async () => {
  // Reuse the C5 gold fixture from 43bd042 (blob 061097f6), not examples generated for this resolver.
  type Case = { callerFile: string; symbol: string; goldFile: string; goldLine: number; files: Record<string, string> };
  const url = new URL("../test-fixtures/coding-retrieval-gold.json", import.meta.url);
  const { cases } = JSON.parse(await readFile(url, "utf8")) as { cases: Case[] };
  const files = new Map(cases.flatMap(task => Object.entries(task.files)));
  for (const [file, source] of files) await write(file, source);
  const typed = cases.filter(task => task.callerFile.endsWith(".ts"));
  expect(typed).toHaveLength(10);
  for (const { callerFile: path, symbol, goldFile: file, goldLine: line } of typed) {
    const lines = files.get(path)!.split("\n");
    const index = lines.findIndex(text => text.includes(symbol + "("));
    const result = await run({ ...call, path, symbol, line: index + 1, column: lines[index]!.indexOf(symbol) + 1 });
    expect(result.output, path).toMatchObject({ status: "unique", semantic: false,
      definition: { file, line, name: symbol, sha256: hash(files.get(file)!) } });
  }
  for (const [file, source] of files) expect(await readFile(join(root, file), "utf8")).toBe(source);
});

it("picks the imported JS file over a more frequent same-name example, with a fresh source hash and no edits", async () => {
  const caller = "import { solve } from './live.js';\nsolve();";
  const example = leaf + "// solve\n".repeat(32);
  await write("caller.js", caller);
  await write("example.js", example);
  const reads = vi.spyOn(reader, "readIndexedSource");
  for (const source of [leaf, leaf.replace("42", "43")]) {
    await write("live.js", source);
    expect(await run({ ...call, path: "./caller.js" })).toMatchObject({ status: "success", output: {
      status: "unique", semantic: false, definition: { file: "live.js", line: 1, column: 17, name: "solve", sha256: hash(source) },
    } });
    expect(await readFile(join(root, "live.js"), "utf8")).toBe(source);
  }
  expect(reads.mock.calls.map(([path]) => path)).not.toContain(join(root, "example.js"));
  expect((await readdir(root)).sort()).toEqual(["caller.js", "example.js", "live.js"]);
  expect(await readFile(join(root, "caller.js"), "utf8")).toBe(caller);
  expect(await readFile(join(root, "example.js"), "utf8")).toBe(example);
});

it("follows a renamed import and named re-export, preserving 1-based UTF-16 columns and CRLF bytes", async () => {
  const prefix = "/* 🙂🙂🙂 */ ";
  const decl = prefix + "export function ";
  const source = "// header\r\n" + decl + "calculate() { return 1; }\r\n";
  await write("src/caller.ts", "import { handle as solve } from './api';\r\n" + prefix + "solve();\r\n");
  await write("src/api.ts", "export { calculate as handle } from '../lib/math';");
  await write("lib/math.ts", source);
  const result = await run({ ...call, path: "src/caller.ts", column: prefix.length + 1 });
  expect(result).toMatchObject({ status: "success", output: { status: "unique", semantic: false,
    definition: { file: "lib/math.ts", line: 2, column: decl.length + 1, name: "calculate", sha256: hash(source) } } });
});

it.each(["import", "re-export"])("distinguishes an aliased %s's remote name from the selected binding", async kind => {
  const fromCaller = kind === "import";
  const edge = fromCaller ? "import" : "export";
  const targets = [
    edge + " { solve as alternate } from './other.js';",
    edge + " { solve } from './live.js';",
  ].join("\n");
  await write("caller.js", (fromCaller ? targets : "import { solve } from './api.js';") + "\nsolve();");
  if (!fromCaller) await write("api.js", targets);
  await write("other.js", leaf.replace("42", "99"));
  await write("live.js", leaf);
  const reads = vi.spyOn(reader, "readIndexedSource");
  const result = await run({ ...call, path: "caller.js", line: fromCaller ? 3 : 2 });
  expect(result.output).toMatchObject({ status: "unique", semantic: false,
    definition: { file: "live.js", name: "solve", sha256: hash(leaf) } });
  expect(reads.mock.calls.map(([file]) => file)).not.toContain(join(root, "other.js"));
});

it("does not treat an aliased import's original spelling as a local binding", async () => {
  await write("live.ts", leaf);
  await write("caller.ts", "import { solve as alternate } from './live';\nsolve();");
  expect(await run()).toMatchObject(unresolved);
});

it("does not guess between two extensionless module candidates", async () => {
  await write("caller.ts", "import { solve } from './live';\nsolve();");
  await write("live.ts", leaf);
  await write("live.js", leaf);
  const result = await run();
  expect(result).toMatchObject({ status: "success", output: { status: "ambiguous", semantic: false } });
  expect(result.output).not.toHaveProperty("definition");
});

it("requires the requested name and position to agree on a direct call, not just the import", async () => {
  const header = "import { solve } from './live';";
  await write("caller.ts", header + "\nsolve();");
  await write("live.ts", leaf);
  for (const overrides of [{ line: 1, column: header.indexOf("solve") + 1 }, { column: 6 }, { symbol: "other" }]) {
    expect(await run({ ...call, ...overrides })).toMatchObject(unresolved);
  }
});

it("does not resolve type-only imports or exports as values", async () => {
  await write("live.ts", leaf);
  for (const clause of ["type { solve }", "{ type solve }"]) {
    await write("caller.ts", "import " + clause + " from './live';\nsolve();");
    expect(await run()).toMatchObject(unresolved);
    await write("caller.ts", "import { solve } from './api';\nsolve();");
    await write("api.ts", "export " + clause + " from './live';");
    expect(await run()).toMatchObject(unresolved);
  }
});

it("allows six source files but never traverses a seventh", async () => {
  await write("caller.ts", "import { solve } from './step1.ts';\nsolve();");
  for (let i = 1; i <= 4; i++) await write("step" + i + ".ts", "export { solve } from './step" + (i + 1) + ".ts';");
  await write("step5.ts", leaf);
  expect(await run()).toMatchObject({ output: { status: "unique", definition: { file: "step5.ts" } } });
  await write("step5.ts", "export { solve } from './step6.ts';");
  await write("step6.ts", leaf);
  const reads = vi.spyOn(reader, "readIndexedSource");
  expect(await run()).toMatchObject(unresolved);
  expect(reads.mock.calls.map(([path]) => path)).not.toContain(join(root, "step6.ts"));
});

it.each([
  ["missing module", "./missing", "solve()"],
  ["unsupported tsconfig alias", "@/live", "solve()"],
  ["cycle", "./cycle", "solve()"],
  ["star re-export", "./barrel", "solve()"],
  ["shadowed import", "./live", "function f(solve: () => number) { return solve(); }"],
  ["string literal", "./live", "const text = 'solve()';"],
  ["member call", "./live", "obj.solve()"],
  ["oversized candidate", "./large", "solve()"],
  ["invalid UTF-8", "./invalid", "solve()"],
])("abstains on %s even when a matching definition exists elsewhere", async (_name, specifier, line) => {
  await write("caller.ts", "import { solve } from '" + specifier + "';\n" + line);
  await write("live.ts", leaf);
  if (specifier === "@/live") await write("tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./*"]}}}');
  if (specifier === "./cycle") await write("cycle.ts", "export { solve } from './cycle';");
  if (specifier === "./barrel") await write("barrel.ts", "export * from './live';");
  if (specifier === "./large") await write("large.ts", leaf + " ".repeat(128 * 1024));
  if (specifier === "./invalid") await write("invalid.ts", Buffer.concat([Buffer.from(leaf + "//"), Buffer.from([0xff])]));
  const result = await run({ ...call, column: line.lastIndexOf("solve") + 1 });
  expect(result).toMatchObject(unresolved);
  expect(result.output).not.toHaveProperty("definition");
});

it("does not read an imported file excluded by a nested ignore rule", async () => {
  await write("caller.ts", "import { solve } from './src/live.ts';\nsolve();");
  await write("src/.gitignore", "live.ts\n");
  await write("src/live.ts", leaf);
  const reads = vi.spyOn(reader, "readIndexedSource");
  expect(await run()).toMatchObject(unresolved);
  expect(reads.mock.calls.map(([path]) => path)).not.toContain(join(root, "src/live.ts"));
});

it("checks the original permission engine again before reading a transitive dependency", async () => {
  await write("caller.ts", "import { solve } from './api';\nsolve();");
  await write("api.ts", "export { solve } from './private';");
  await write("private.ts", leaf);
  const reads = vi.spyOn(reader, "readIndexedSource");
  for (const effect of ["deny", "ask"] as const) {
    const checked: string[] = [];
    const permission: PermissionEngine = { async evaluate({ target }) {
      checked.push(target!);
      return { effect: target === "private.ts" ? effect : "allow", reason: "fixture" };
    } };
    expect(await run(call, { permission })).toMatchObject(unresolved);
    expect(checked).toContain("private.ts");
  }
  expect(reads.mock.calls.map(([path]) => path)).toContain(join(root, "api.ts"));
  expect(reads.mock.calls.map(([path]) => path)).not.toContain(join(root, "private.ts"));
});

it("does not turn permission to read only the caller into permission to read its imports", async () => {
  await write("caller.ts", "import { solve } from './live.ts';\nsolve();");
  await write("live.ts", leaf);
  const reads = vi.spyOn(reader, "readIndexedSource");
  const result = await run(call, { permissions: {
    rules: ["caller.ts", ".gitignore"].map(pattern => ({ action: "read", resource: "file", pattern, effect: "allow" })), defaultEffect: "deny",
  } });
  expect(result).toMatchObject(unresolved);
  expect(reads.mock.calls.map(([path]) => path)).toEqual([join(root, "caller.ts")]);
});

it("refuses both direct and linked workspace escapes without reading outside source", async () => {
  await write("../sibling/live.ts", leaf);
  await symlink(join(dirname(root), "sibling"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const reads = vi.spyOn(reader, "readIndexedSource");
  for (const module of ["../sibling/live.ts", "./link/live.ts"]) {
    await write("caller.ts", "import { solve } from '" + module + "';\nsolve();");
    expect(await run()).toMatchObject(unresolved);
  }
  expect(await run({ ...call, path: "../sibling/live.ts" })).toMatchObject({ status: "denied" });
  expect(new Set(reads.mock.calls.map(([path]) => path))).toEqual(new Set([join(root, "caller.ts")]));
});

it("does not convert cancellation during a source read into an unresolved result", async () => {
  await write("caller.ts", "import { solve } from './live';\nsolve();");
  await write("live.ts", leaf);
  const controller = new AbortController(), read = reader.readIndexedSource;
  const reads = vi.spyOn(reader, "readIndexedSource").mockImplementationOnce(async (...args) => {
    const text = await read(...args);
    controller.abort();
    return text;
  });
  expect(await run(call, { signal: controller.signal })).toMatchObject({ status: "cancelled" });
  expect(reads).toHaveBeenCalledTimes(1);
});

it("reports competing JSX and TypeScript sources instead of picking a file", async () => {
  await write("caller.ts", "import { solve } from './live.jsx';\nsolve();");
  await write("live.ts", leaf);
  await write("live.jsx", leaf.replace("42", "99"));
  const result = await run();
  expect(result.status).toBe("success");
  expect(result.output).toEqual({ status: "ambiguous", semantic: false });
});

it("abstains when an exact extensionless ESM file shadows a suffixed file", async () => {
  await write("package.json", '{"type":"module"}');
  await write("caller.mjs", "import { solve } from './live';\nsolve();");
  await write("live", leaf);
  await write("live.js", leaf.replace("42", "99"));
  const reads = vi.spyOn(reader, "readIndexedSource");
  expect(await run({ ...call, path: "caller.mjs" })).toMatchObject(unresolved);
  expect(reads.mock.calls.map(([file]) => file)).toEqual([join(root, "caller.mjs")]);
});

it("uses one approval for the same caller with or without a dot slash prefix", async () => {
  await write("caller.ts", "import { solve } from './live.ts';\nsolve();");
  await write("live.ts", leaf);
  for (const path of ["caller.ts", "./caller.ts"]) {
    const approved: string[] = [];
    const result = await run({ ...call, path }, {
      permissions: { rules: [{ action: "read", resource: "file", pattern: "**/caller.ts", effect: "ask" }], defaultEffect: "allow" },
      approval: { async resolve(request) {
        approved.push(request.target);
        return { id: request.id, value: "allow", decidedAt: Date.now() };
      } },
    });
    expect(approved).toEqual(["caller.ts"]);
    expect(result, path).toMatchObject({ status: "success", output: { status: "unique", definition: { file: "live.ts" } } });
  }
});
