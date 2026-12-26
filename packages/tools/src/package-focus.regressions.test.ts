import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import type { PackageFocusOutput } from "./package-focus.js";
import { createRepoMapTool, makeRepoMapResolver } from "./tools/repo-map-tool.js";

let root: string;
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ar-package-focus-"))); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); });
async function write(path: string, text: string) {
  const dest = join(root, path); await fs.mkdir(dirname(dest), { recursive: true }); await fs.writeFile(dest, text);
}
async function pkg(dir: string, name: string, dependencies = {}, scripts = { test: "node verify.mjs" }) {
  await write(dir + "/package.json", JSON.stringify({ name, main: "src/index.js", dependencies, scripts }));
}
const target = "@app/math";
async function fixture() {
  await write("package.json", JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
  await pkg("packages/math", target);
  await pkg("packages/cart", "@app/cart", { [target]: "workspace:*" });
  await pkg("packages/shipping", "@app/shipping", { [target]: "^1.0.0" });
  await pkg("packages/site", "@app/site", { "@app/cart": "workspace:*" });
  await pkg("archive/unrelated", "@app/archive", { [target]: "workspace:*" });
  await write("packages/math/src/index.js", "exports.total = () => 1;\n");
  await write("packages/cart/src/index.js", "exports.cart = () => 1;\n");
  await write("packages/shipping/src/index.js", "exports.shipping = () => 1;\n");
}
function setup(signal = new AbortController().signal, allow = true) {
  const resolver = makeRepoMapResolver();
  const registry = new ToolRegistry(); registry.register(createRepoMapTool(resolver));
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const ctx: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }], defaultEffect: "deny" },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { timeoutMs: 10000, maxOutputBytes: 100000 } },
  };
  return { resolver, spec: registry.specs().find(s => s.name === "repo_map")!, ctx,
    run: async (args: Record<string, unknown>) => {
      const id = newToolCallId();
      return orch.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
        call: { id, name: "repo_map", args } }, ctx);
    },
  };
}
it("projects exact target and direct reverse dependency candidates, not unrelated/transitive nodes or the global file tree", async () => {
  await fixture();
  const { run, spec } = setup();
  expect(spec.inputSchema.properties).toHaveProperty("packageName");
  const result = await run({ packageName: target });
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ overviewOmitted: true, packageFocus: {
    source: "observed-package-graph", requestedName: target, overviewComplete: true, exhaustive: false,
    observedPackages: 5, targetMatches: 1, selection: "unique",
    target: { dir: "packages/math", name: target, entrypoints: ["src/index.js"], testCommands: ["test: node verify.mjs"] },
    directDependents: [
      { dir: "packages/cart", name: "@app/cart", testCommands: ["test: node verify.mjs"] },
      { dir: "packages/shipping", name: "@app/shipping", testCommands: ["test: node verify.mjs"] },
    ], matchedDirectDependents: 2, omittedDirectDependents: 0,
  } });
  expect(Object.keys(result.output as object).sort()).toEqual(["overviewOmitted", "packageFocus"]);
  expect(JSON.stringify(result.output)).not.toMatch(/packages\/site|archive\/unrelated/);
});
it("does not interpret missing/case-mismatched or duplicate observed names as a unique package", async () => {
  await fixture(); const { run } = setup();
  for (const name of ["@app/MATH", "@app/missing"]) {
    const result = await run({ packageName: name });
    expect(result.output).toMatchObject({ packageFocus: { selection: "not-observed", targetMatches: 0, exhaustive: false } });
    expect(result.output).not.toHaveProperty("packageFocus.target");
    expect(result.output).not.toHaveProperty("packageFocus.directDependents");
  }
  await pkg("packages/duplicate", target);
  const result = await run({ packageName: target, refresh: true });
  expect(result.output).toMatchObject({ packageFocus: { selection: "ambiguous", targetMatches: 2, exhaustive: false } });
  expect(result.output).not.toHaveProperty("packageFocus.target");
  expect(result.output).not.toHaveProperty("packageFocus.directDependents");
});
it("preserves incomplete overview state and never claims exhaustive dependency coverage", async () => {
  await fixture(); const { run } = setup();
  expect((await run({ packageName: target, maxFiles: 1 })).output).toMatchObject({
    packageFocus: { overviewComplete: false, exhaustive: false, targetMatches: 0, selection: "not-observed" },
  });
});
it("bounds rows and bytes, counts omitted dependents, and does not cut a script", async () => {
  await fixture();
  for (let i = 0; i < 20; i++) await pkg("packages/c" + String(i).padStart(2, "0"), "c" + i, { [target]: "workspace:*" });
  const { run } = setup();
  const result = await run({ packageName: target });
  expect(result.output).toMatchObject({ packageFocus: { matchedDirectDependents: 22, omittedDirectDependents: 6 } });
  expect((result.output as PackageFocusOutput).packageFocus.directDependents).toHaveLength(16);
  // Names and directory strings can themselves be long; ensure the total
  // serialized budget, not just the number of rows, limits the projection.
  for (let i = 0; i < 16; i++) await pkg("packages/c" + String(i).padStart(2, "0"), "x".repeat(700) + i, { [target]: "workspace:*" });
  const long = await run({ packageName: target, refresh: true });
  const focus = (long.output as PackageFocusOutput).packageFocus;
  expect(Buffer.byteLength(JSON.stringify(long.output))).toBeLessThanOrEqual(8192);
  expect(focus.directDependents!.length).toBeLessThan(16);
  expect(focus.matchedDirectDependents! - focus.directDependents!.length).toBe(focus.omittedDirectDependents);
  for (const hint of focus.directDependents!) if (hint.name.startsWith("x")) expect(hint.name).toMatch(/^x{700}\d+$/u);
  await pkg("packages/math", target, {}, { test: "node " + "x".repeat(9000) });
  const omittedTarget = await run({ packageName: target, refresh: true });
  expect(omittedTarget.output).toMatchObject({ packageFocus: { selection: "unique", targetMatches: 1, targetOmitted: true, exhaustive: false } });
  expect(omittedTarget.output).not.toHaveProperty("packageFocus.target");
  expect(Buffer.byteLength(JSON.stringify(omittedTarget.output))).toBeLessThanOrEqual(8192);
});
it("keeps default inventory and existing code-only query behavior, and rejects ambiguous selectors before scanning", async () => {
  await fixture(); const { run, resolver, ctx } = setup();
  const spy = vi.spyOn(resolver, "resolve");
  for (const input of [{ packageName: " " }, { packageName: "a\n" }, { packageName: target, query: "math" },
    { packageName: target, queryPath: "packages" }, { packageName: target, includeOverview: true },
    { packageName: target, includeOverview: false, query: "math" }, { packageName: target, maxCodeTokens: 128 }]) {
    expect(await run(input)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
    expect(await createRepoMapTool(resolver).execute(input, ctx)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
  }
  expect(spy).not.toHaveBeenCalled();
  expect((await run({})).output).toMatchObject({ complete: true, files: expect.any(Array), dependencyGraph: expect.any(Array) });
  expect((await run({ query: "total", queryPath: "packages/math", includeOverview: false })).output)
    .toMatchObject({ overviewOmitted: true, relevantCode: { scope: "packages/math" } });
});
it("uses original workspace traversal boundaries and respects denial and cancellation", async () => {
  await fixture();
  await pkg("packages/node_modules/hidden", "hidden", { [target]: "workspace:*" });
  await pkg("packages/.git/hidden", "hidden-git", { [target]: "workspace:*" });
  await fs.symlink(join(root, "archive/unrelated"), join(root, "packages/link"), process.platform === "win32" ? "junction" : "dir");
  const { run } = setup();
  expect((await run({ packageName: target })).output).toMatchObject({ packageFocus: { matchedDirectDependents: 2 } });
  const denied = setup(new AbortController().signal, false);
  const deniedSpy = vi.spyOn(denied.resolver, "resolve");
  expect(await denied.run({ packageName: target })).toMatchObject({ status: "denied" });
  expect(deniedSpy).not.toHaveBeenCalled();
  expect(await setup(AbortSignal.abort()).run({ packageName: target })).toMatchObject({ status: "cancelled" });
  const ac = new AbortController(), cancelled = setup(ac.signal);
  const original = cancelled.resolver.resolve.bind(cancelled.resolver);
  vi.spyOn(cancelled.resolver, "resolve").mockImplementation(async (...args) => { const map = await original(...args); ac.abort(); return map; });
  expect(await cancelled.run({ packageName: target })).toMatchObject({ status: "cancelled" });
});
