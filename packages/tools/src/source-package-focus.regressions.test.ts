import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { discoverCommandsTool } from "./tools/discover-commands-tool.js";
import { discoverCommands } from "./command-discovery.js";

let root: string;
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ar-source-package-"))); });
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); });
async function write(path: string, text: string | Buffer) {
  const dest = join(root, path); await fs.mkdir(dirname(dest), { recursive: true }); await fs.writeFile(dest, text);
}
const sourceFile = "packages/web/src/sub/index.cjs";
const nearest = "packages/web/package.json";
const rootManifest = JSON.stringify({ name: "root", packageManager: "npm@11.0.0", workspaces: ["packages/*"], scripts: { test: "node wrong.cjs" } });
const selectedManifest = JSON.stringify({ name: "web", scripts: { test: "node verify.cjs", lint: "node lint.cjs" } });
async function fixture() {
  await write("package.json", rootManifest);
  await write(nearest, selectedManifest);
  await write(sourceFile, "exports.rate = () => 1;\n");
  await write("packages/other/package.json", JSON.stringify({ name: "other", scripts: { test: "node unrelated.cjs" } }));
  await write("packages/other/src/index.cjs", "");
  await write("archive/noise.txt", "unrelated");
}
function setup(signal = new AbortController().signal, allow = true) {
  const registry = new ToolRegistry(); registry.register(discoverCommandsTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const ctx: ToolExecutionContext = { cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }], defaultEffect: "deny" },
    sandboxPolicy: { filesystem: { mode: "read-only" }, network: { mode: "deny" }, process: { timeoutMs: 10000, maxOutputBytes: 100000 } } };
  return { spec: registry.specs().find(spec => spec.name === "discover_commands")!, ctx, run: (args: Record<string, unknown>) => {
    const id = newToolCallId();
    return orch.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId, call: { id, name: "discover_commands", args } }, ctx);
  } };
}
it("selects the closest observed manifest and preserves the original package-manager invocation evidence", async () => {
  await fixture(); const { run, spec } = setup();
  expect(spec.inputSchema.properties).toHaveProperty("forSourceFile");
  const ordinary = (await run({ packageFile: nearest, includeInvocations: true })).output;
  const focused = (await run({ forSourceFile: sourceFile, includeInvocations: true })).output;
  expect(focused).toEqual({ ...(ordinary as object), sourceSelection: { file: sourceFile, packageFile: nearest, resolved: true } });
  expect(focused).toMatchObject({ discovered: [
    { kind: "lint", command: "node lint.cjs", invocation: { command: "npm", args: ["run", "lint"], cwd: join(root, "packages/web") } },
    { kind: "test", command: "node verify.cjs", invocation: { command: "npm", args: ["run", "test"], cwd: join(root, "packages/web") } },
  ], sourceFilesChecked: ["package.json", nearest] });
  expect(JSON.stringify(focused)).not.toMatch(/wrong\.cjs|unrelated\.cjs/);
});
it("applies the kind filter inside the observed package before the output cap", async () => {
  await fixture();
  const scripts = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`lint:${i}`, "node lint.cjs"]));
  await write(nearest, JSON.stringify({ name: "web", scripts: { ...scripts, "test:focus": "node verify.cjs" } }));
  const { run } = setup();
  const broad = await run({ forSourceFile: sourceFile });
  expect(broad.output).toMatchObject({ packageSelection: { omittedCommands: 6 } });
  expect(JSON.stringify(broad.output)).not.toContain("node verify.cjs");
  const result = await run({ forSourceFile: sourceFile, kind: "test", includeInvocations: true });
  expect(result.output).toMatchObject({
    sourceSelection: { file: sourceFile, packageFile: nearest, resolved: true },
    kindSelection: { kind: "test", matchedCommands: 1, excludedCommands: 65, omittedCommands: 0 },
    discovered: [{ command: "node verify.cjs", invocation: { cwd: join(root, "packages/web") } }],
    summary: { test: "node verify.cjs" },
  });
});
it("uses the explicitly selected discovery root and supports standalone nested packages without fabricating root observations", async () => {
  await fixture(); const { run } = setup();
  const scoped = (await run({ path: "packages/web", forSourceFile: "src/sub/index.cjs" })).output;
  expect(scoped).toMatchObject({ root: join(root, "packages/web"), sourceSelection: { file: "src/sub/index.cjs", packageFile: "package.json", resolved: true },
    packageSelection: { file: "package.json", resolved: true } });
  await fs.rm(join(root, "package.json"));
  const standalone = (await run({ forSourceFile: sourceFile })).output;
  expect(standalone).toMatchObject({ sourceSelection: { file: sourceFile, packageFile: nearest, resolved: true }, sourceFilesChecked: [nearest] });
  await fs.rm(join(root, nearest));
  expect((await run({ forSourceFile: sourceFile })).output).toMatchObject({ discovered: [], sourceSelection: { resolved: false, reason: "manifest-not-observed" } });
});
it("never falls back to a farther manifest when the nearer boundary is excluded, invalid or oversized", async () => {
  await fixture(); const { run } = setup();
  const closer = "packages/web/src/package.json";
  await write(closer, JSON.stringify({ name: "private", scripts: { test: "node private.cjs" } }));
  const opened = vi.spyOn(fs, "open"); syncBuiltinESMExports();
  const excluded = (await run({ forSourceFile: sourceFile })).output;
  expect(excluded).toMatchObject({ discovered: [], sourceSelection: { packageFile: closer, resolved: false, reason: "manifest-not-admitted" } });
  expect(opened.mock.calls.map(call => String(call[0]))).not.toContain(join(root, closer));
  opened.mockRestore(); syncBuiltinESMExports();
  // Admit the closer directory, but never fall back when it cannot be parsed.
  await write("package.json", JSON.stringify({ name: "root", workspaces: ["packages/*", "packages/*/src"] }));
  await write(closer, "{ broken");
  expect((await run({ forSourceFile: sourceFile })).output).toMatchObject({ discovered: [], sourceSelection: { packageFile: closer, resolved: false, reason: "manifest-invalid" } });
  await write(closer, Buffer.alloc(256 * 1024 + 1, 32));
  expect((await run({ forSourceFile: sourceFile })).output).toMatchObject({ discovered: [], sourceSelection: { packageFile: closer, resolved: false, reason: "manifest-unavailable" } });
});
it("does not fall back past an observed nonregular closer marker or root workspace declaration", async () => {
  await fixture(); const { run } = setup();
  const closer = "packages/web/src/package.json";
  await fs.mkdir(join(root, closer));
  expect((await run({ forSourceFile: sourceFile })).output).toMatchObject({
    discovered: [], sourceSelection: { packageFile: closer, resolved: false, reason: "manifest-unavailable" },
  });
  await fs.rm(join(root, closer), { recursive: true });
  await fs.mkdir(join(root, "pnpm-workspace.yaml"));
  expect((await run({ forSourceFile: sourceFile })).output).toMatchObject({
    discovered: [], sourceSelection: { packageFile: nearest, resolved: false, reason: "manifest-unavailable" },
  });
});
it("withholds hints for missing/unobserved files, linked directories and linked manifests", async () => {
  await fixture(); const { run } = setup();
  expect((await run({ forSourceFile: "packages/web/src/missing.cjs" })).output).toMatchObject({ discovered: [], sourceSelection: { resolved: false, reason: "source-not-observed" } });
  await fs.symlink(join(root, "packages/web"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  expect((await run({ forSourceFile: "alias/src/sub/index.cjs" })).output).toMatchObject({ discovered: [], sourceSelection: { resolved: false } });
  if (process.platform !== "win32") {
    await fs.symlink(join(root, sourceFile), join(root, "packages/web/src/link.cjs"), "file");
    expect((await run({ forSourceFile: "packages/web/src/link.cjs" })).output).toMatchObject({ discovered: [], sourceSelection: { resolved: false, reason: "source-unavailable" } });
    await write("archive/manifest.json", selectedManifest);
    await fs.rm(join(root, nearest));
    await fs.symlink(join(root, "archive/manifest.json"), join(root, nearest), "file");
    expect((await run({ forSourceFile: sourceFile })).output).toMatchObject({ discovered: [], sourceSelection: { resolved: false, reason: "manifest-unavailable" } });
    await fs.rm(join(root, nearest)); await write(nearest, selectedManifest);
    await fs.rm(join(root, "package.json")); await fs.symlink(join(root, "archive/manifest.json"), join(root, "package.json"), "file");
    expect((await run({ forSourceFile: sourceFile })).output).toMatchObject({ discovered: [], sourceSelection: { resolved: false, reason: "manifest-unavailable" } });
  }
});
it("retains incomplete-scan evidence and makes no source selection from a partial inventory", async () => {
  await fixture(); const orig = fs.readdir.bind(fs);
  vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
    if (String(args[0]) === join(root, "archive")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return orig(...args);
  }) as typeof fs.readdir); syncBuiltinESMExports();
  const { run } = setup();
  expect((await run({ forSourceFile: sourceFile, includeInvocations: true })).output).toMatchObject({
    discovered: [], sourceSelection: { resolved: false, reason: "incomplete-traversal" }, traversal: { complete: false, unreadableDirectories: 1 },
  });
});
it("preserves the broad and exact-script selectors; rejects invalid or mixed selectors before scanning", async () => {
  await fixture(); const { run, ctx } = setup();
  const scan = vi.spyOn(fs, "readdir");
  for (const input of [{ forSourceFile: sourceFile, packageFile: nearest }, { forSourceFile: sourceFile, scriptName: "test" },
    { forSourceFile: "" }, { forSourceFile: "../outside.cjs" }, { forSourceFile: "/tmp/a.cjs" }, { forSourceFile: "C:\\a.cjs" },
    { forSourceFile: "packages/*/a.cjs" }, { forSourceFile: "packages/./web/source.cjs" }, { forSourceFile: "a/".repeat(32) + "b" }]) {
    expect(await run(input)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
    expect(await discoverCommandsTool.execute(input, ctx)).toMatchObject({ status: "failed", error: { code: "TOOL_SCHEMA_ERROR" } });
    await expect(discoverCommands(root, input)).rejects.toThrow("forSourceFile");
  }
  expect(scan).not.toHaveBeenCalled();
  expect((await run({})).output).toMatchObject({ discovered: expect.arrayContaining([{ kind: "test", command: "node wrong.cjs", file: "package.json", confidence: "high", scriptName: "test", source: "package.json" }]) });
  expect((await run({ packageFile: nearest, scriptName: "lint" })).output).toMatchObject({
    discovered: [{ kind: "lint", command: "node lint.cjs" }], scriptSelection: { name: "lint", resolved: true },
  });
});
it("honors permission denial/cancellation and does not run discovered scripts", async () => {
  await fixture();
  await write(nearest, JSON.stringify({ scripts: { test: "node -e \"require('fs').writeFileSync('unexpected','bad')\"" } }));
  const spy = vi.spyOn(fs, "readdir");
  const denied = await setup(new AbortController().signal, false).run({ forSourceFile: sourceFile });
  expect(denied.status).toBe("denied"); expect(spy).not.toHaveBeenCalled();
  expect(await setup(AbortSignal.abort()).run({ forSourceFile: sourceFile })).toMatchObject({ status: "cancelled" });
  expect(spy).not.toHaveBeenCalled();
  const { run } = setup(); expect((await run({ forSourceFile: sourceFile })).status).toBe("success");
  await expect(fs.access(join(root, "unexpected"))).rejects.toThrow();
});
