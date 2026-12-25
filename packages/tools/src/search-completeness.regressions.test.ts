import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { repoTree } from "./navigate.js";
import { repoTreeTool } from "./tools/navigation-tools.js";
import { discoverCommandsTool } from "./tools/discover-commands-tool.js";
import { searchFilesTool } from "./tools/search-files.js";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "ar-search-completeness-")); });
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); await fs.rm(root, { recursive: true, force: true }); });
function setup(signal = new AbortController().signal, allow = true) {
  const registry = new ToolRegistry(); registry.register(repoTreeTool); registry.register(searchFilesTool); registry.register(discoverCommandsTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const context: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write" }, network: { mode: "deny" }, process: { timeoutMs: 2000, maxOutputBytes: 100000 } },
  };
  return async (name: string, args: Record<string, unknown>) => {
    syncBuiltinESMExports(); const id = newToolCallId();
    return orch.execute({ id, sessionId: context.sessionId, turnId: context.turnId, agentId: context.agentId, call: { id, name, args } }, context);
  };
}

describe("repo_tree reports unavailable and incomplete scopes", () => {
  it.each(["missing", "file.txt"])("does not call %s an empty directory", async path => {
    await fs.writeFile(join(root, "file.txt"), "actual file");
    const result = await setup()("repo_tree", { path });
    expect(result.status).toBe("failed"); expect(result.error?.message).toContain("SCAN_INCOMPLETE");
    expect(result.metadata).toMatchObject({ complete: false, unavailableScope: true });
    expect(result.evidence).toBeUndefined();
    // The standalone navigation utility retains its old array contract.
    expect(await repoTree({ root, relPath: path })).toEqual([]);
  });
  it.each([false, true])("reports an unreadable subtree, includeSummary=%s", async includeSummary => {
    await fs.mkdir(join(root, "blocked")); await fs.writeFile(join(root, "visible.txt"), "visible");
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "blocked")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return actual(...args);
    }) as typeof fs.readdir);
    const result = await setup()("repo_tree", { includeSummary });
    if (includeSummary) {
      expect(result.status).toBe("success");
      expect(result.output).toMatchObject({ summary: { complete: false, unreadableDirectories: 1 }, entries: expect.arrayContaining([{ path: "visible.txt", type: "file", depth: 1 }]) });
    } else {
      expect(result.status).toBe("failed"); expect(result.error?.message).toContain("SCAN_INCOMPLETE");
      expect(result.output).toContainEqual({ path: "visible.txt", type: "file", depth: 1 });
    }
  });
  it("distinguishes a verified empty directory from a missing one", async () => {
    await fs.mkdir(join(root, "empty"));
    const result = await setup()("repo_tree", { path: "empty", includeSummary: true });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: true, unavailableScope: false, unreadableDirectories: 0 }, entries: [] });
  });
  it("exposes bounded entry and depth traversal without changing legacy arrays", async () => {
    await fs.mkdir(join(root, "a")); await fs.writeFile(join(root, "a", "nested.txt"), "nested"); await fs.writeFile(join(root, "z.txt"), "tail");
    const invoke = setup();
    const capped = await invoke("repo_tree", { maxEntries: 1, includeSummary: true });
    expect(capped.status).toBe("success"); expect(capped.output).toMatchObject({ summary: { complete: false, limitReached: true }, entries: [{ path: "a", type: "dir", depth: 1 }] });
    const depth = await invoke("repo_tree", { depth: 1, includeSummary: true });
    expect(depth.output).toMatchObject({ summary: { complete: false, depthLimitReached: true } });
    const legacy = await invoke("repo_tree", { maxEntries: 1 });
    expect(legacy.status).toBe("success"); expect(legacy.output).toEqual([{ path: "a", type: "dir", depth: 1 }]);
  });
});

describe("search_files model-visible completeness", () => {
  it("exposes a capped scan and preserves its directly usable paths", async () => {
    await fs.mkdir(join(root, "src"));
    await fs.writeFile(join(root, "src", "a.ts"), "a"); await fs.writeFile(join(root, "src", "b.ts"), "b");
    const invoke = setup();
    const result = await invoke("search_files", { pattern: "*.ts", path: "src", maxResults: 1, includeSummary: true });
    expect(result.status).toBe("success");
    expect(result.output).toEqual({ summary: { complete: false, limitReached: true }, hits: ["src/a.ts"] });
    const legacy = await invoke("search_files", { pattern: "*.ts", path: "src", maxResults: 1 });
    expect(legacy.status).toBe("success"); expect(legacy.output).toEqual(["src/a.ts"]);
  });
  it.each(["EACCES", "EPERM", "ENOENT", "ENOTDIR", "ESTALE"])("retains readable paths after a child listing fails with %s", async code => {
    await fs.mkdir(join(root, "unavailable")); await fs.mkdir(join(root, "src"));
    await fs.writeFile(join(root, "src", "visible.ts"), "readable");
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "unavailable")) throw Object.assign(new Error("child listing failed"), { code });
      return actual(...args);
    }) as typeof fs.readdir);
    const invoke = setup();
    const result = await invoke("search_files", { pattern: "*.ts", includeSummary: true });
    expect(result.status).toBe("success");
    expect(result.output).toEqual({ hits: ["src/visible.ts"], summary: { complete: false, limitReached: false, unreadableDirectories: 1 } });
    expect(result.metadata).toMatchObject({ complete: false, unreadableDirectories: 1 });
    expect((await invoke("search_files", { pattern: "*.ts" })).status).toBe("failed");
    expect((await invoke("search_files", { pattern: "*.ts", path: "unavailable", includeSummary: true })).status).toBe("failed");
  });

  it.each([
    ["./*.ts", ["top.ts"]],
    ["s?c/*.ts", ["src/child.ts", "src/deepmatch.ts"]],
    ["src/deep*/**/*.ts", ["src/deep/match.ts"]],
    ["src/deep**/match.ts", ["src/deep/match.ts", "src/deepmatch.ts"]],
  ] as const)("skips unreadable directories that cannot contain a match for %s", async (pattern, expected) => {
    await fs.mkdir(join(root, "unrelated"));
    await fs.mkdir(join(root, "src", "deep"), { recursive: true });
    for (const name of ["top.ts", "src/child.ts", "src/deep/match.ts", "src/deepmatch.ts"]) {
      await fs.writeFile(join(root, name), "source");
    }
    const actual = fs.readdir.bind(fs);
    const reads = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "unrelated")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return actual(...args);
    }) as typeof fs.readdir);
    const result = await setup()("search_files", { pattern, includeSummary: true });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ summary: { complete: true, limitReached: false } });
    const { hits } = result.output as { hits: string[] };
    expect([...hits].sort()).toEqual(expected);
    const directories = reads.mock.calls.map(([path]) => String(path));
    expect(directories).not.toContain(join(root, "unrelated"));
    if (pattern === "./*.ts") expect(directories).toEqual([root]);
  });

  it("still fails on process-wide errors and honours abort during a failed child read", async () => {
    await fs.mkdir(join(root, "child"));
    const ac = new AbortController();
    const actual = fs.readdir.bind(fs);
    let cancelling = false;
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "child")) {
        if (cancelling) ac.abort();
        throw Object.assign(new Error("cannot list child"), { code: cancelling ? "ENOENT" : "EMFILE" });
      }
      return actual(...args);
    }) as typeof fs.readdir);
    const invoke = setup(ac.signal);
    const args = { pattern: "*.ts", includeSummary: true };
    expect((await invoke("search_files", args)).status).toBe("failed");
    cancelling = true;
    expect((await invoke("search_files", args)).status).toBe("cancelled");
  });

  it("can prove a completed empty scan", async () => {
    await fs.writeFile(join(root, "a.ts"), "a");
    const result = await setup()("search_files", { pattern: "*.py", includeSummary: true });
    expect(result.output).toEqual({ summary: { complete: true, limitReached: false }, hits: [] });
  });
  it.each(["search_files", "repo_tree"])("retains denial and pre-abort before %s enumeration", async name => {
    const reads = vi.spyOn(fs, "readdir");
    const args = { pattern: "*", includeSummary: true };
    expect((await setup(undefined, false)(name, args)).status).toBe("denied");
    const ac = new AbortController(); ac.abort();
    expect((await setup(ac.signal)(name, args)).status).toBe("cancelled");
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("discover_commands traversal", () => {
  it("scans each directory once and retains only declared workspace packages", async () => {
    for (const dir of ["packages/app", "packages/.venv/stub", "other"]) {
      await fs.mkdir(join(root, dir), { recursive: true });
      await fs.writeFile(join(root, dir, "package.json"), JSON.stringify({ scripts: { test: "node test.cjs" } }));
    }
    await fs.writeFile(join(root, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", workspaces: ["packages/**"] }));
    const reads = vi.spyOn(fs, "readdir");
    const result = await setup()("discover_commands", { includeInvocations: true });
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({ discovered: [{ file: "packages/app/package.json", invocation: { command: "npm" } }] });
    const seen = reads.mock.calls.map(([dir]) => String(dir));
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it.each([false, true])("stops without evidence after cancellation inside a directory read (read failed=%s)", async fail => {
    await fs.mkdir(join(root, "src"));
    await fs.writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    const controller = new AbortController();
    const actual = fs.readdir.bind(fs);
    const reads = vi.spyOn(fs, "readdir").mockImplementationOnce((async (...args: Parameters<typeof fs.readdir>) => {
      controller.abort();
      if (fail) throw Object.assign(new Error("interrupted"), { code: "EACCES" });
      return actual(...args);
    }) as typeof fs.readdir);
    const manifests = vi.spyOn(fs, "readFile");
    const result = await setup(controller.signal)("discover_commands", {});
    expect(result.status).toBe("cancelled");
    expect(result.output).toBeUndefined();
    expect(result.evidence).toBeUndefined();
    expect(reads).toHaveBeenCalledTimes(1);
    expect(manifests).not.toHaveBeenCalled();
  });

  it("stops reading manifests when cancelled during metadata loading", async () => {
    await fs.writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    const controller = new AbortController();
    const actual = fs.readFile.bind(fs);
    const reads = vi.spyOn(fs, "readFile").mockImplementationOnce((async (...args: Parameters<typeof fs.readFile>) => {
      controller.abort();
      return actual(...args);
    }) as typeof fs.readFile);
    const result = await setup(controller.signal)("discover_commands", {});
    expect(result.status).toBe("cancelled");
    expect(result.evidence).toBeUndefined();
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("distinguishes an unavailable root from a readable empty scope", async () => {
    const invoke = setup();
    const missing = await invoke("discover_commands", { path: "missing" });
    expect(missing.status).toBe("failed");
    expect(missing.evidence).toBeUndefined();
    const empty = await invoke("discover_commands", {});
    expect(empty.status).toBe("success");
    expect(empty.output).toMatchObject({ discovered: [], summary: {} });
  });

  it("reports the file ceiling alongside discoveries from the root manifest", async () => {
    await fs.writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    const [manifest] = await fs.readdir(root, { withFileTypes: true });
    // Simulate a large directory listing without provisioning 20k fixture files.
    vi.spyOn(fs, "readdir").mockResolvedValueOnce(Array(20_001).fill(manifest));
    const result = await setup()("discover_commands", {});
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({
      summary: { test: "node check.cjs" },
      traversal: { complete: false, unreadableDirectories: 0, fileLimitReached: true },
    });
  });

  it("retains readable discoveries and reports omitted directories", async () => {
    await fs.mkdir(join(root, "blocked"));
    await fs.writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "blocked")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return actual(...args);
    }) as typeof fs.readdir);
    const result = await setup()("discover_commands", {});
    expect(result.status).toBe("success");
    expect(result.output).toMatchObject({
      summary: { test: "node check.cjs" },
      traversal: { complete: false, unreadableDirectories: 1, fileLimitReached: false },
    });
  });
});

describe("discover_commands exact package selection", () => {
  async function pkg(dir: string, body: object) {
    await fs.mkdir(join(root, dir), { recursive: true });
    await fs.writeFile(join(root, dir, "package.json"), JSON.stringify(body));
  }

  it("keeps workspace runner evidence for a package buried by root variants without reading siblings", async () => {
    const scripts = Object.fromEntries(Array.from({ length: 61 }, (_, i) => ["test:" + i, "node task-" + i]));
    await pkg(".", { scripts, workspaces: ["modules/*"], packageManager: "npm@11.0.0" });
    await pkg("modules/tool", { scripts: { test: "node check.cjs" } });
    await pkg("modules/tool-legacy", { scripts: { test: "node wrong.cjs" } });
    await fs.writeFile(join(root, "Makefile"), "test:\n\tnode wrong.cjs\n");
    const invoke = setup();
    const packageFile = "modules/tool/package.json";
    const broad = await invoke("discover_commands", { includeInvocations: true });
    const rows = (broad.output as { discovered: { file: string }[] }).discovered;
    expect(rows).toHaveLength(60);
    expect(rows.every(row => row.file === "package.json")).toBe(true);
    expect(broad.output).not.toHaveProperty("packageSelection");
    const local = await invoke("discover_commands", { path: "modules/tool", includeInvocations: true });
    expect(local.output).not.toHaveProperty("discovered.0.invocation");

    const reads = vi.spyOn(fs, "readFile");
    const focused = await invoke("discover_commands", { packageFile, includeInvocations: true });
    expect(focused.status).toBe("success");
    expect(focused.output).toMatchObject({
      packageSelection: { file: packageFile, resolved: true, omittedCommands: 0 },
      sourceFilesChecked: ["package.json", packageFile],
      summary: { test: "node check.cjs" },
      discovered: [{ file: packageFile, scriptName: "test", invocation: {
        command: "npm", args: ["run", "test"], cwd: join(root, "modules", "tool"),
      } }],
    });
    expect(reads.mock.calls.map(([file]) => String(file))).not.toContain(join(root, "modules/tool-legacy/package.json"));
    expect(reads.mock.calls.map(([file]) => String(file))).not.toContain(join(root, "Makefile"));
  });

  it("retains canonical scripts inside the 60-command cap and does not invent a runner", async () => {
    const scripts = Object.fromEntries(Array.from({ length: 61 }, (_, i) => ["test:" + i, "node check-" + i]));
    await pkg(".", { workspaces: ["apps/*"], packageManager: "npm@11.0.0" });
    await pkg("apps/space app", { scripts: { ...scripts, typecheck: "tsc" }, packageManager: "unsupported" });
    const packageFile = "apps/space app/package.json";
    const result = await setup()("discover_commands", { packageFile, includeInvocations: true });
    expect(result.output).toMatchObject({
      packageSelection: { file: packageFile, resolved: true, omittedCommands: 2 }, summary: { typecheck: "tsc" },
    });
    const rows = (result.output as { discovered: object[] }).discovered;
    expect(rows).toHaveLength(60);
    expect(rows.every(row => !("invocation" in row))).toBe(true);
  });

  it("uses the selected root, rejects non-members and never falls back to the root script", async () => {
    await pkg("project", { workspaces: ["apps/*", "!apps/old"], scripts: { test: "node root.cjs" } });
    await pkg("project/apps/old", { scripts: { test: "node wrong.cjs" } });
    await pkg("project/apps/empty", {});
    await pkg("apps/empty", { scripts: { test: "node wrong.cjs" } });
    const invoke = setup();
    for (const dir of ["old", "missing", "empty"]) {
      const packageFile = "apps/" + dir + "/package.json";
      const result = await invoke("discover_commands", { path: "project", packageFile });
      expect(result.output).toMatchObject({
        discovered: [], summary: {}, packageSelection: { file: packageFile, resolved: dir === "empty", omittedCommands: 0 },
      });
    }
  });

  it("reports a partial enumeration without assuming a package manager", async () => {
    await pkg(".", { packageManager: "npm@11.0.0", workspaces: ["apps/*"] });
    await pkg("apps/new", { scripts: { test: "node actual.cjs" } });
    await fs.mkdir(join(root, "blocked"));
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "blocked")) throw new Error("unreadable");
      return actual(...args);
    }) as typeof fs.readdir);
    const result = await setup()("discover_commands", { packageFile: "apps/new/package.json", includeInvocations: true });
    expect(result.output).toMatchObject({
      packageSelection: { resolved: true }, traversal: { complete: false, unreadableDirectories: 1 },
      discovered: [{ file: "apps/new/package.json", command: "node actual.cjs" }],
    });
    expect(result.output).not.toHaveProperty("discovered.0.invocation");
  });

  it("rejects invalid selectors, denied scope and cancellation before enumerating", async () => {
    const dirs = vi.spyOn(fs, "readdir");
    const reads = vi.spyOn(fs, "readFile");
    for (const packageFile of ["", "/package.json", "../package.json", "a//package.json", "a/./package.json",
      "C:/app/package.json", "a\\package.json", "*/package.json", "foo.json"]) {
      expect((await setup()("discover_commands", { packageFile })).status).toBe("failed");
    }
    const args = { packageFile: "app/package.json" };
    expect((await setup(undefined, false)("discover_commands", args)).status).toBe("denied");
    expect((await setup()("discover_commands", { ...args, path: ".." })).status).toBe("denied");
    expect((await setup(AbortSignal.abort())("discover_commands", args)).status).toBe("cancelled");
    expect(dirs).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("discover_commands exact verification script selection", () => {
  const packageFile = "apps/prices/package.json";
  const scriptName = "test:zz-display";
  async function pkg(dir: string, body: object) {
    await fs.mkdir(join(root, dir), { recursive: true });
    await fs.writeFile(join(root, dir, "package.json"), JSON.stringify(body));
  }
  async function workspace(scripts: Record<string, unknown>, extras: object = {}) {
    await pkg(".", { workspaces: ["apps/*"], packageManager: "npm@11.0.0", scripts: { [scriptName]: "node wrong-root.cjs" } });
    await pkg("apps/prices", { scripts, ...extras });
    await pkg("apps/other", { scripts: { [scriptName]: "node wrong-other.cjs" } });
  }

  it("returns the exact script omitted by the cap with inherited runner evidence", async () => {
    const scripts = Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["test:" + String(i).padStart(2, "0"), "node other.cjs"]));
    await workspace({ ...scripts, test: "node standard.cjs", [scriptName]: "node actual.cjs" });
    const invoke = setup();
    const broad = await invoke("discover_commands", { packageFile, includeInvocations: true });
    expect(broad.status).toBe("success");
    const rows = (broad.output as { discovered: { scriptName?: string }[] }).discovered;
    expect(rows).toHaveLength(60);
    expect(rows.some(row => row.scriptName === scriptName)).toBe(false);
    expect(broad.output).not.toHaveProperty("scriptSelection");
    const reads = vi.spyOn(fs, "readFile");
    const focused = await invoke("discover_commands", { packageFile, scriptName, includeInvocations: true });
    expect(focused.status).toBe("success");
    expect(focused.output).toMatchObject({
      packageSelection: { file: packageFile, resolved: true, omittedCommands: 66 },
      scriptSelection: { name: scriptName, resolved: true },
      sourceFilesChecked: ["package.json", packageFile],
      discovered: [{ kind: "test", file: packageFile, command: "node actual.cjs", scriptName, invocation: {
        command: "npm", args: ["run", scriptName], cwd: join(root, "apps/prices"),
      } }],
      summary: { test: "node actual.cjs" },
    });
    expect((focused.output as { discovered: unknown[] }).discovered).toHaveLength(1);
    expect(reads.mock.calls.map(([file]) => String(file))).not.toContain(join(root, "apps/other/package.json"));
  });

  it("does not substitute same-named sibling/root scripts, casing or an unclassified script", async () => {
    await workspace({ "test:ZZ-display": "node case.cjs", custom: "node custom.cjs", "test:empty": "", "test:invalid": 4 });
    for (const name of [scriptName, "custom", "test:empty", "test:invalid"]) {
      const result = await setup()("discover_commands", { packageFile, scriptName: name, includeInvocations: true });
      expect(result.output).toMatchObject({
        packageSelection: { file: packageFile, resolved: true, omittedCommands: 1 },
        scriptSelection: { name, resolved: false }, discovered: [], summary: {},
      });
    }
    const result = await setup()("discover_commands", { packageFile: "apps/missing/package.json", scriptName });
    expect(result.output).toMatchObject({
      packageSelection: { resolved: false }, scriptSelection: { name: scriptName, resolved: false }, discovered: [], summary: {},
    });
  });

  it("preserves the partial-scan guard against suggesting an inferred invocation", async () => {
    await workspace({ [scriptName]: "node actual.cjs" });
    await fs.mkdir(join(root, "blocked"));
    const actual = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === join(root, "blocked")) throw new Error("unreadable");
      return actual(...args);
    }) as typeof fs.readdir);
    const result = await setup()("discover_commands", { packageFile, scriptName, includeInvocations: true });
    expect(result.output).toMatchObject({
      scriptSelection: { name: scriptName, resolved: true }, traversal: { complete: false, unreadableDirectories: 1 },
      discovered: [{ scriptName, command: "node actual.cjs" }],
    });
    expect(result.output).not.toHaveProperty("discovered.0.invocation");
  });

  it("supports a known script without guessing an unavailable runner", async () => {
    await workspace({ [scriptName]: "node actual.cjs" }, { packageManager: "unsupported" });
    for (const includeInvocations of [true, false]) {
      const result = await setup()("discover_commands", { packageFile, scriptName, includeInvocations });
      expect(result.output).toMatchObject({ scriptSelection: { resolved: true }, discovered: [{ scriptName }] });
      expect(result.output).not.toHaveProperty("discovered.0.invocation");
    }
  });

  it("rejects missing package or unsafe names before reading any file", async () => {
    const dirs = vi.spyOn(fs, "readdir"), reads = vi.spyOn(fs, "readFile");
    for (const args of [{ scriptName }, ...["", "*", "test:?", "-test", "test;echo", "test fake", "x".repeat(129)].map(name => ({ packageFile, scriptName: name }))]) {
      const result = await setup()("discover_commands", args);
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
    }
    expect(dirs).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
  });

  it("retains permission, scope and cancellation gates for an exact script", async () => {
    const dirs = vi.spyOn(fs, "readdir"), reads = vi.spyOn(fs, "readFile");
    const args = { packageFile, scriptName };
    expect((await setup(undefined, false)("discover_commands", args)).status).toBe("denied");
    expect((await setup()("discover_commands", { ...args, path: ".." })).status).toBe("denied");
    expect((await setup(AbortSignal.abort())("discover_commands", args)).status).toBe("cancelled");
    expect(dirs).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
  });
});
