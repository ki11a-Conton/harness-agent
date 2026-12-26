import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newAgentId, newSessionId, newToolCallId, type ToolExecutionContext } from "@ar/contracts";
import { createProductionTools, ToolOrchestrator, ToolRegistry } from "@ar/tools";
import { afterEach, expect, it } from "vitest";
import * as focus from "./verification-focus.js";
const command = (command: string, args?: string[]) => ({ kind: "command" as const, command, args });
const a = "packages/a/a.test.cjs", b = "packages/b/b.test.cjs";

it("recognizes one literal Node/pytest file-list command in configured argument order, leaving the single matcher unchanged", () => {
  expect(focus.multipleTestTargets([command(`node --test ./${b} ${a}`)])).toEqual([b, a]);
  expect(focus.multipleTestTargets([command("node", ["--test", a, b])])).toEqual([a, b]);
  expect(focus.multipleTestTargets([command("pytest tests/test_one.py tests/other_test.py")])).toEqual(["tests/test_one.py", "tests/other_test.py"]);
  expect(focus.multipleTestTargets([command("python3", ["-m", "pytest", "test_a.py", "test_b.py", "test_c.py", "test_d.py"])])).toEqual(["test_a.py", "test_b.py", "test_c.py", "test_d.py"]);
  expect(focus.singleTestTarget([command(`node --test ${a}`)])).toBe(a);
  expect(focus.singleTestTarget([command(`node --test ${a} ${b}`)])).toBeUndefined();
  expect(focus.multipleTestTargets([command(`node --test ${a}`)])).toBeUndefined();
});
it("fails closed on partial or ambiguous multi-file grammar, including duplicates and shell syntax", () => {
  expect(focus.multipleTestTargets()).toBeUndefined();
  expect(focus.multipleTestTargets([command(`node --test ${a}`), command(`node --test ${b}`)])).toBeUndefined();
  for (const check of [
    command(`node --test ${a} ./${a}`), command(`node --test ${a} ../${b}`), command(`node --test ${a} /tmp/f.test.cjs`),
    command(`node --test ${a} C:\\f.test.cjs`), command(`node --test ${a} .git/private.test.cjs`), command(`node --test ${a} node_modules/private.test.cjs`),
    command(`node --test ${a} *.test.cjs`), command(`node --test ${a} "${b}"`), command(`node --test ${a} ${b} && echo ok`),
    command(`node --test ${a} ${b}\nls`), command(`node --test ${a}  ${b}`), command(`node --test ${a} ${b} --test-name-pattern=x`),
    command(`node --test ${a} ${b} c.test.cjs d.test.cjs e.test.cjs`), command("node", ["--test", a, b, "--test"]),
    command("python", ["-m", "pytest", "test_x.py", "test_y.py::test_x"]), command("pytest test_x.py test_y.js"),
    command("node", ["--test", a, "x".repeat(260) + ".test.cjs"]), command("node --test", [a, b]),
    command("node", ["--test", a, `${b};whoami`]), command("node", ["--test", a, "a b.test.cjs"]),
  ]) expect(focus.multipleTestTargets([check])).toBeUndefined();
});

it("advertises the receipt only in a host-bound multi-target tool, without changing the frozen prompt text", () => {
  const deps = { networkMode: "deny", availableTools: () => [] };
  const getDescription = (tools: ReturnType<typeof createProductionTools>) => tools.find(tool => tool.name === "search_files")!.description;
  const ordinary = getDescription(createProductionTools(deps));
  expect(getDescription(createProductionTools({ ...deps, verificationTarget: a }))).toBe(ordinary);
  expect(getDescription(createProductionTools({ ...deps, verificationTargets: [b, a] }))).toContain("verificationTargetIndices");
  expect(focus.FOCUS_GUIDANCE).toBe("When locating tests use search_files with includeSummary=true. If the current search returns summary.verificationTargetIndex, it is the zero-based index in hits of the exact path named by a configured check. Inspect the relevant assertions before editing. This is only a path match, not permission or a test result. Do not weaken checks.");
});

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 8 }))); });
async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ar-multi-focus-"))); roots.push(cwd);
  const write = async (path: string) => { const file = join(cwd, path); await mkdir(dirname(file), { recursive: true }); await writeFile(file, ""); };
  for (const path of [a, b, "packages/a/b.test.cjs", "archive/a.test.cjs", "archive/b.test.cjs"]) await write(path);
  return { cwd, write };
}
function search(cwd: string, targets?: readonly string[], options: { allow?: boolean; root?: string; single?: string; signal?: AbortSignal } = {}) {
  const registry = new ToolRegistry();
  for (const tool of createProductionTools({ networkMode: "deny", availableTools: () => registry.names(),
    workspaceRoot: () => options.root ?? cwd, verificationTargets: targets, verificationTarget: options.single })) registry.register(tool);
  const orchestrator = new ToolOrchestrator({ registry, workspaceRoot: cwd });
  const context: ToolExecutionContext = { cwd, sessionId: newSessionId(), agentId: newAgentId(), signal: options.signal ?? new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: options.allow === false ? "deny" : "allow" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write" }, network: { mode: "deny" }, process: { timeoutMs: 2000, maxOutputBytes: 100000 } } };
  return (args: Record<string, unknown>) => { const id = newToolCallId();
    return orchestrator.execute({ id, sessionId: context.sessionId, agentId: context.agentId, call: { id, name: "search_files", args } }, context); };
}
const query = { pattern: "*.test.cjs", includeSummary: true };
it("marks all existing exact targets in configured order, without reordering hits or copying command bytes", async () => {
  const { cwd } = await fixture(); const baseline = (await search(cwd)(query)).output as { hits: string[]; summary: object };
  const result = await search(cwd, [b, a])(query);
  expect(result.output).toEqual({ ...baseline, summary: { ...baseline.summary, verificationTargetIndices: [baseline.hits.indexOf(b), baseline.hits.indexOf(a)] } });
  expect(result.output).not.toHaveProperty("summary.verificationTargetIndex");
  expect(JSON.stringify(result.output)).not.toContain("node --test");
});
it("withholds all multi hints when any target is out of scope, excluded, linked, omitted, or unmatched", async () => {
  const { cwd } = await fixture();
  const run = search(cwd, [b, a]), baseline = search(cwd);
  for (const args of [{ ...query, path: "packages/a" }, { ...query, excludeGlobs: ["packages/b/**"] }, { ...query, maxResults: 2 },
    { ...query, includeSummary: false }, { ...query, mode: "similar", pattern: "a.test.cjs" }, { ...query, mode: "fuzzy", pattern: "a.test.cjs" }]) {
    expect((await run(args)).output).toEqual((await baseline(args)).output);
  }
  await symlink(join(cwd, "packages/a"), join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
  for (const target of ["missing.test.cjs", "alias/a.test.cjs", "packages/A/a.test.cjs"]) {
    expect((await search(cwd, [a, target])(query)).output).toEqual((await baseline(query)).output);
  }
});
it("leaves the original permission/root/cancel and duplicate-configuration boundaries intact", async () => {
  const { cwd } = await fixture(); const baseline = (await search(cwd)(query)).output;
  for (const run of [search(cwd, [a, b], { root: join(cwd, "other") }), search(cwd, [a, a]), search(cwd, [a, b], { single: a }), search(cwd, [a])]) {
    expect((await run(query)).output).toEqual(baseline);
  }
  const denied = await search(cwd, [a, b], { allow: false })(query);
  expect(denied.status).not.toBe("success"); expect(denied.output).toBeUndefined();
  expect((await search(cwd, [a, b], { signal: AbortSignal.abort() })(query)).status).toBe("cancelled");
});
it("keeps existing 128-hit and encoded receipt limits", async () => {
  const { cwd, write } = await fixture();
  for (let i = 0; i < 128; i++) await write(`noise/${i}.test.cjs`);
  expect((await search(cwd, [a, b])(query)).output).toEqual((await search(cwd)(query)).output);
  for (let i = 0; i < 90; i++) await write(`long/${String(i).padStart(3, "0")}-${"x".repeat(190)}.test.cjs`);
  const scoped = { ...query, excludeGlobs: ["noise/**"] };
  const broad = (await search(cwd)(scoped)).output;
  expect(Buffer.byteLength(JSON.stringify(broad))).toBeGreaterThan(16_384);
  expect((await search(cwd, [a, b])(scoped)).output).toEqual(broad);
});
