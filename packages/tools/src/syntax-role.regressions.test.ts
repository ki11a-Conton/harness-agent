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
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ar-syntax-role-")); });
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); });
async function write(path: string, content: string) {
  const name = join(root, path);
  await mkdir(dirname(name), { recursive: true }); await writeFile(name, content);
}
const consumer = "import { calculate } from './engine.js';\nexport const value = calculate(1);\n";
const fixture = async (dense = true) => {
  await write("src/engine.js", "export function calculate(n) { return n * 10; }\n");
  await write("src/consumer.js", consumer);
  if (dense) for (let i = 0; i < 4; i++) await write("src/example" + i + ".js", "export function calculate(n) { return n; }\n");
};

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
const request = { symbol: "calculate", path: "src", mode: "syntax", maxResults: 2 };
it.each([false, true])("filters references before a definition-heavy result cap; local definition feature=%s", async definition => {
  await fixture();
  const { run, spec } = setup(definition);
  expect(spec.inputSchema.properties).toMatchObject({ role: { enum: ["definition", "import", "reference"] } });
  const legacy = await run(request);
  expect(legacy.output).toMatchObject({ complete: false, limitReason: "max_results", hits: [
    { role: "definition" }, { role: "definition" },
  ] });
  const filtered = await run({ ...request, maxResults: 1, role: "reference" });
  expect(filtered.status).toBe("success");
  expect(filtered.output).toMatchObject({ semantic: false, roleFilter: "reference", complete: true, hits: [
    { role: "reference", file: "src/consumer.js", line: 2, sha256: createHash("sha256").update(consumer).digest("hex") },
  ] });
  expect(filtered.output).not.toHaveProperty("limitReached");
});

it("independently filters imports and definitions, reporting a cap only on matching roles", async () => {
  await fixture();
  const { run } = setup();
  expect((await run({ ...request, role: "import", maxResults: 1 })).output).toMatchObject({
    complete: true, roleFilter: "import", hits: [{ role: "import", file: "src/consumer.js", line: 1 }],
  });
  expect((await run({ ...request, role: "definition" })).output).toMatchObject({
    complete: false, roleFilter: "definition", limitReason: "max_results",
    hits: [{ role: "definition" }, { role: "definition" }],
  });
});
it("keeps the default complete mixed hits, order, and shape", async () => {
  await fixture(false);
  const { run } = setup();
  const result = await run({ ...request, maxResults: 3 });
  expect(result.output).toMatchObject({ complete: true, semantic: false, hits: [
    { role: "definition", file: "src/engine.js" },
    { role: "import", file: "src/consumer.js", line: 1 },
    { role: "reference", file: "src/consumer.js", line: 2 },
  ] });
  expect(result.output).not.toHaveProperty("roleFilter");
});
it("treats zero matching references as scoped evidence, and preserves incomplete scans", async () => {
  await write("src/only.ts", "export const calculate = 1;\nconst label = 'calculate'; // calculate\n");
  const { run } = setup();
  expect((await run({ ...request, role: "reference" })).output).toMatchObject({ complete: true, roleFilter: "reference", hits: [] });
  // An over-budget source still makes the filtered search incomplete.
  await write("src/oversize.ts", " ".repeat(512 * 1024 + 1));
  expect((await run({ ...request, role: "reference" })).output).toMatchObject({ complete: false, roleFilter: "reference", hits: [] });
  expect((await run({ ...request, path: "missing", role: "reference" })).output).toMatchObject({ complete: false, roleFilter: "reference", hits: [] });
});
it("finds reference candidates in another supported language without treating strings or import as references", async () => {
  await write("src/example.py", "from util import calculate\nvalue = calculate(1)\nlabel = 'calculate'\n# calculate\n");
  const { run } = setup();
  expect((await run({ ...request, path: "src/example.py", role: "reference", maxResults: 1 })).output).toMatchObject({
    complete: true, semantic: false, roleFilter: "reference", hits: [{ role: "reference", line: 2, file: "src/example.py" }],
  });
});
it("preserves role scope through the byte limit without returning any other role", async () => {
  await write("src/consumer.js", "function calculate(x) {}\n" + Array.from({ length: 500 }, () => 'calculate("' + "x".repeat(200) + '");\n').join(""));
  const { run } = setup();
  const result = await run({ ...request, role: "reference", maxResults: 1000 });
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ complete: false, roleFilter: "reference", limitReason: "output_bytes" });
  const hits = (result.output as { hits: Array<{ role: string }> }).hits;
  expect(hits.length).toBeGreaterThan(0);
  expect(hits.every(hit => hit.role === "reference")).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThanOrEqual(64 * 1024);
});
it.each([false, true])("rejects unsupported role/mode combinations before parsing; definition feature=%s", async definition => {
  await fixture(false);
  const { run } = setup(definition);
  const parser = vi.spyOn(syntaxParser, "withSyntaxTree");
  for (const args of [
    { ...request, role: "arbitrary" },
    { ...request, mode: "lexical", role: "reference" },
    { ...request, mode: undefined, role: "import" },
    { symbol: "calculate", path: "src/consumer.js", mode: "definition", role: "definition", line: 2, column: 22 },
  ]) expect(await run(args)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  expect(parser).not.toHaveBeenCalled();
});
it("keeps ignored sources, symlinks, denied/escaping paths and cancellation outside the result", async () => {
  await fixture(false);
  await write(".gitignore", "ignored/\n");
  await write("ignored/decoy.js", "calculate(99);");
  await symlink(join(root, "ignored"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  const input = { ...request, path: ".", role: "reference" };
  const { run } = setup();
  expect((await run(input)).output).toMatchObject({ complete: true, roleFilter: "reference", hits: [{ file: "src/consumer.js" }] });
  expect(await setup(false, new AbortController().signal, false).run(input)).toMatchObject({ status: "denied" });
  expect((await run({ ...input, path: ".." })).status).not.toBe("success");
  expect(await setup(false, AbortSignal.abort()).run(input)).toMatchObject({ status: "cancelled" });
});
