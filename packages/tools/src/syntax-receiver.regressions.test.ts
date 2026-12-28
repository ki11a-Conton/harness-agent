import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { createProductionTools } from "./production-tools.js";

let root: string;
let tools: ToolOrchestrator;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ar-receiver-")));
  const registry = new ToolRegistry();
  for (const tool of createProductionTools({ networkMode: "deny", availableTools: () => registry.names() })) registry.register(tool);
  tools = new ToolOrchestrator({ registry, workspaceRoot: root });
});
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));

function call(name: string, args: Record<string, unknown>, allow = true) {
  const id = newToolCallId();
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal: new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }], defaultEffect: "deny" },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { maxOutputBytes: 65536 } },
  };
  return tools.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId, call: { id, name, args } }, ctx);
}

const structure = { mode: "outline", outlineScope: "structure" };
const fixtures = [
  {
    path: "price.go", name: "Quote", first: "Basic", second: "Retail",
    lines: ["package price", "func (Basic) Quote() int { return 7 }", "",
      "func (r /* note */ *Retail[T]) Quote(input Input) int {", "  return 41", "}"],
    decoys: ["r", "T", "Input", "int"],
  },
  {
    path: "price.rs", name: "quote", first: "Basic", second: "Retail",
    lines: ["impl Basic {", "  fn quote(&self) -> i32 { 7 }", "}", "impl<T> Pricing<T> for Retail<T> {",
      "  fn quote(&self) -> i32 {", "    41", "  }", "}"],
    decoys: ["Pricing", "T", "i32"],
  },
];
for (const { path, name, first, second, lines, decoys } of fixtures) {
  const source = lines.join("\r\n");
  const sha256 = createHash("sha256").update(source).digest("hex");
  const qualified = second + "." + name;
  const start = lines.findIndex(line => line.includes("41")) - 1;
  const content = lines.slice(start, start + 3).join("\r\n");
  it("round trips structure owners into versioned reads in " + path, async () => {
    await writeFile(join(root, path), source);
    const query = { ...structure, path, outlineQuery: name };
    const result = await call("symbol_search", query);
    expect(result.output).toMatchObject({ complete: true, sha256, definitionsMatched: 2,
      hits: [{ owner: first, name }, { owner: second, name }] });
    expect(JSON.stringify(result.output)).not.toMatch(/return|Pricing|Input|note/);
    const hit = (result.output as { hits: Array<{ owner: string; name: string }> }).hits[1]!;
    const read = await call("read_file", { path, versioned: true, scopeSymbol: hit.owner + "." + hit.name });
    expect(read.output).toMatchObject({ sha256, content, truncated: false, scope: { name, startLine: start + 1, endLine: start + 3 } });
    const plain = await call("symbol_search", { mode: "outline", path });
    expect(JSON.stringify(plain.output)).not.toContain('"owner"');
    expect((await call("symbol_search", query)).output).toEqual(result.output);
  });

  it("keeps request order and source order separate for qualified methods in " + path, async () => {
    await writeFile(join(root, path), source);
    const scopeSymbols = [qualified, first + "." + name];
    const batch = await call("read_file", { path, versioned: true, scopeSymbols });
    expect(batch.output).toMatchObject({ sha256, scopes: scopeSymbols.map(symbol => ({ symbol })),
      ranges: [{ content: lines[1] }, { content }] });
    const plain = await call("read_file", { path, scopeSymbol: name });
    expect(plain.error?.message).toContain("Ambiguous scopeSymbol");
    expect(plain.error?.message).not.toMatch(/Retail|Basic|return/);
    expect(plain.output).toBeUndefined();
  });

  it("never picks a method by a parameter, trait or return type in " + path, async () => {
    await writeFile(join(root, path), source);
    for (const decoy of decoys) {
      const result = await call("read_file", { path, versioned: true, scopeSymbols: [qualified, decoy + "." + name] });
      expect(result.error?.message).toContain("No supported declaration matches scopeSymbols[1]");
      expect(result.error?.message).not.toContain("scopeSymbols[0]");
      expect(result.output).toBeUndefined();
      expect(result.evidence).toBeUndefined();
    }
    expect((await call("read_file", { path, scopeSymbol: qualified }, false)).status).toBe("denied");
    expect((await call("symbol_search", { ...structure, path }, false)).status).toBe("denied");
  });
}

it("keeps Go receivers separate from lexical parents and handles comments and parentheses", async () => {
  const path = "lib.go", method = "func (/* receiver */ v *(Cache[T])) Get() {}";
  await writeFile(join(root, path), ["package lib", method, "func (x Cache[T]) Put() {}", "func Free() {}"].join("\n") + "\n");
  const args = { path, scopeSymbol: "Cache.Get" };
  expect((await call("read_file", args)).output).toMatchObject({ parents: [], content: method });
  expect((await call("read_file", { path, scopeLine: 2 })).output).toMatchObject({ parents: [], content: method });
  expect((await call("read_file", { path, scopeSymbol: "Cache.Free" })).status).toBe("failed");
  expect((await call("read_file", { path, scopeSymbol: "Cache.Put" })).status).toBe("success");
});

it("retains Rust module paths without making generic impls compete with their struct", async () => {
  const path = "lib.rs";
  await writeFile(join(root, path), ["mod left {", "  struct Cache<T>(T);", "  impl<T> Cache<T> {",
    "    fn get(&self) {}", "  }", "}", "mod right {", "  impl<T> Cache<T> {", "    fn get(&self) {}", "  }", "}"].join("\n"));
  const read = (scopeSymbol: string) => call("read_file", { path, scopeSymbol });
  expect((await read("Cache.get")).error?.message).toContain("Ambiguous scopeSymbol. Declaration start lines [4,9]");
  expect((await read("right.Cache.get")).output).toMatchObject({ scopeLine: 9 });
  expect((await call("read_file", { path, scopeSymbols: ["left.Cache", "left.Cache.get"] })).output)
    .toMatchObject({ scopes: [{ kind: "struct_item" }, { kind: "function_item" }] });
});

it("declines unsupported targets and suppresses owners on recovered trees", async () => {
  const path = "lib.rs";
  await writeFile(join(root, path), "impl<T> Read for (T, Job) { fn run(&self) {} }\nfn free() {}");
  const outline = () => call("symbol_search", { ...structure, path });
  expect(JSON.stringify((await outline()).output)).not.toContain('"owner"');
  expect((await call("read_file", { path, scopeSymbol: "Job.run" })).status).toBe("failed");
  await writeFile(join(root, path), "impl<T> Job<T> { fn run(&self) {} }\nfn broken(");
  const result = await outline();
  expect(result.output).toMatchObject({ complete: false });
  expect(JSON.stringify(result.output)).not.toContain('"owner"');
  expect((await call("read_file", { path, scopeSymbol: "Job.run" })).error?.message).toContain("syntax errors");
});

it.each(["x, y Cache", "x Cache, y Other", "p **Cache", "*pkg.Cache"])("does not guess a Go receiver from %s", async receiver => {
  const path = "lib.go";
  await writeFile(join(root, path), "package lib\nfunc (" + receiver + ") Get() {}\n");
  const result = await call("symbol_search", { ...structure, path });
  expect(result.output).toMatchObject({ complete: true, hits: [{ name: "Get" }] });
  expect(JSON.stringify(result.output)).not.toContain('"owner"');
  expect((await call("read_file", { path, scopeSymbol: "Cache.Get" })).status).toBe("failed");
});

it("limits owner hints to valid selector segments and counts their UTF-8 bytes", async () => {
  const path = "lib.go", owner = "库".repeat(80);
  const methods = Array.from({ length: 250 }, (_, i) => "func (*" + owner + "[T]) Get" + i + "() {}");
  await writeFile(join(root, path), ["package lib", "func (x " + owner + "X) Long() {}", ...methods, ""].join("\n"));
  const result = await call("symbol_search", { ...structure, path, maxResults: 500 });
  expect(result.output).toMatchObject({ complete: false, limitReason: "output_bytes", definitionsObserved: 251 });
  expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThanOrEqual(65536);
  const hits = (result.output as { hits: Array<{ owner?: string }> }).hits;
  expect(hits[0]).not.toHaveProperty("owner");
  expect(hits[1]?.owner).toBe(owner);
  expect((await call("read_file", { path, scopeSymbol: owner + ".Get249" })).output).toMatchObject({ content: methods.at(-1) });
});

it("does not choose a Rust method when two trait impls share the same target", async () => {
  const path = "lib.rs";
  await writeFile(join(root, path), "impl<T> A for Job<T> { fn run(&self) {} }\nimpl<T> B for Job<T> { fn run(&self) {} }");
  const read = await call("read_file", { path, scopeSymbol: "Job.run", versioned: true });
  expect(read.error?.message).toContain("Ambiguous scopeSymbol. Declaration start lines [1,2]");
  expect(read.output).toBeUndefined();
  expect(read.evidence).toBeUndefined();
});
