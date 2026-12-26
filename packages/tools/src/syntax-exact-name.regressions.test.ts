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
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ar-syntax-exact-")); });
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
const request = { symbol: "calculate", path: "src", mode: "syntax", role: "definition", maxResults: 1 };
it.each([false, true])("uses exact parser spelling before the cap, local definition feature=%s", async definition => {
  await write("src/a-decoy.ts", "export function Calculate(n: number) { return n; }");
  await write("src/z-engine.ts", "export function calculate(n: number) { return n * 10; }");
  const { run, spec } = setup(definition);
  expect(spec.inputSchema.properties).toMatchObject({ nameMatch: { enum: ["exact"] } });
  expect((await run(request)).output).toMatchObject({ complete: false, hits: [{ name: "Calculate" }] });
  expect((await run({ ...request, nameMatch: "exact" })).output).toMatchObject({
    complete: true, nameMatch: "exact", roleFilter: "definition", hits: [{ name: "calculate", file: "src/z-engine.ts",
      sha256: createHash("sha256").update("export function calculate(n: number) { return n * 10; }").digest("hex") }],
  });
});
it("does not conflate Unicode compatibility or composed identifier spellings", async () => {
  await write("src/a.ts", "const Ａ = 1; const A = 2; const é = 3; const é = 4;");
  const { run } = setup();
  for (const symbol of ["Ａ", "A", "é", "é"]) {
    expect((await run({ ...request, symbol, nameMatch: "exact" })).output).toMatchObject({
      complete: true, nameMatch: "exact", hits: [{ name: symbol }],
    });
  }
});
it("keeps legacy folded matches and shape", async () => {
  await write("src/a.ts", "const Item = 1; const item = 2;");
  const { run } = setup();
  const result = await run({ ...request, symbol: "ITEM", maxResults: 2 });
  expect(result.output).toMatchObject({ complete: true, hits: [{ name: "Item" }, { name: "item" }] });
  expect(result.output).not.toHaveProperty("nameMatch");
});
it("exact name does not change completeness for skipped files or missing scope", async () => {
  await write("src/a.ts", "const Calculate = 1;");
  const { run } = setup();
  expect((await run({ ...request, nameMatch: "exact" })).output).toMatchObject({ nameMatch: "exact", complete: true, hits: [] });
  await write("src/oversize.ts", " ".repeat(512 * 1024 + 1));
  expect((await run({ ...request, nameMatch: "exact" })).output).toMatchObject({ nameMatch: "exact", complete: false, hits: [] });
  expect((await run({ ...request, path: "missing", nameMatch: "exact" })).output).toMatchObject({ nameMatch: "exact", complete: false, hits: [] });
});
it("exact matches still honor roles and are not semantic references", async () => {
  await write("src/a.py", "from util import calculate\nCalculate(0)\ncalculate(1)\nlabel = 'calculate'\n# calculate\n");
  const { run } = setup();
  expect((await run({ ...request, role: "reference", nameMatch: "exact" })).output).toMatchObject({
    semantic: false, nameMatch: "exact", complete: true, hits: [{ role: "reference", name: "calculate", line: 3 }],
  });
});
it.each([false,true])("rejects exact syntax matcher in other modes and invalid values before parse, local definition=%s", async definition => {
  await write("src/a.ts", "const calculate = 1;");
  const { run } = setup(definition);
  const parser = vi.spyOn(syntaxParser, "withSyntaxTree");
  for (const args of [
    { symbol: "calculate", nameMatch: "exact" },
    { symbol: "calculate", mode: "lexical", nameMatch: "exact" },
    { ...request, nameMatch: "wrong" },
    { symbol: "calculate", path: "src/a.ts", mode: "definition", line: 1, column: 7, nameMatch: "exact" },
  ]) expect(await run(args)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  expect(parser).not.toHaveBeenCalled();
});
it("keeps permissions, ignored paths, symlink and cancelled search boundaries", async () => {
  await write("src/engine.ts", "const calculate = 2;");
  await write(".gitignore", "ignored/\n");
  await write("ignored/a.ts", "const calculate = 1;");
  await symlink(join(root, "ignored"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  const args = { ...request, path: ".", nameMatch: "exact" };
  const { run } = setup();
  expect((await run(args)).output).toMatchObject({ nameMatch: "exact", complete: true, hits: [{ file: "src/engine.ts" }] });
  expect(await setup(false, new AbortController().signal, false).run(args)).toMatchObject({ status: "denied" });
  expect((await run({ ...args, path: ".." })).status).not.toBe("success");
  expect(await setup(false, AbortSignal.abort()).run(args)).toMatchObject({ status: "cancelled" });
});
it("retains name/role scope under the output-byte cap", async () => {
  await write("src/a.js", Array.from({ length: 500 }, () => 'calculate("' + "x".repeat(200) + '");\nCalculate(1);\n').join(""));
  const { run } = setup();
  const result = await run({ ...request, role: "reference", nameMatch: "exact", maxResults: 1000 });
  expect(result.output).toMatchObject({ complete: false, nameMatch: "exact", roleFilter: "reference", limitReason: "output_bytes" });
  const hits = (result.output as { hits: Array<{ name: string; role: string }> }).hits;
  expect(hits.length).toBeGreaterThan(0);
  expect(hits.every(hit => hit.name === "calculate" && hit.role === "reference")).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThanOrEqual(64 * 1024);
});
