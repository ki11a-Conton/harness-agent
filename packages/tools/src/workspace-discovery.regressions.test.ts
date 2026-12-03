import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discoverCommands } from "./command-discovery.js";
import { RepositoryMapCache } from "./repo-map.js";
import { matchGlobDirs, resolveWorkspace } from "./workspace.js";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "ar-workspace-discovery-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function write(file: string, data: string) {
  const path = join(root, file);
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, data);
}

function manifest(name: string, extra = {}) {
  return JSON.stringify({ name, scripts: { test: "node " + name + ".js" }, ...extra });
}

it.each([
  ["block", "packages:\n  - 'pkg #1/*' # production\n  - '!pkg #1/old' # retired\n"],
  ["flow", 'packages: ["pkg #1/*", "!pkg #1/old", "with,comma"] # production\n'],
  ["nested", "catalogs:\n  packages:\n    helper: 1.0.0\npackages:\n  - 'pkg #1/*'\n  - '!pkg #1/old'\n"],
])("reads only top-level pnpm workspace patterns in %s YAML", async (kind, yaml) => {
  await write("pnpm-workspace.yaml", yaml);
  const settings = await resolveWorkspace(root, ["pkg #1/new", "pkg #1/old", "with,comma"]);
  expect(settings.patterns).toEqual(["pkg #1/*", "!pkg #1/old", ...(kind === "flow" ? ["with,comma"] : [])]);
  expect(settings.members).toEqual(["pkg #1/new", ...(kind === "flow" ? ["with,comma"] : [])]);
});

it("recognizes BOM-prefixed package manifests across map and verification discovery", async () => {
  await write("package.json", "\uFEFF" + manifest("root", { workspaces: ["apps/*"], packageManager: "npm@11.0.0" }));
  await write("apps/member/package.json", "\uFEFF" + manifest("member"));
  await write("examples/demo/package.json", manifest("demo"));
  const map = await new RepositoryMapCache({ root }).get();
  const found = await discoverCommands(root, { includeInvocations: true });
  expect.soft(map.packages.map(pkg => pkg.name).sort()).toEqual(["member", "root"]);
  expect(found.discovered.filter(row => row.source === "package.json")
    .map(row => [row.command, row.invocation?.command]).sort()).toEqual([["node member.js", "npm"], ["node root.js", "npm"]]);
});

it.each([
  ["unmatched pattern", { workspaces: ["packages/*"] }],
  ["empty list", { workspaces: [] }],
  ["empty object-form list", { workspaces: { packages: [] } }],
  ["empty pnpm list", {}],
])("keeps unrelated manifests out of an explicit workspace with %s", async (kind, declaration) => {
  await write("package.json", manifest("root", declaration));
  if (kind === "empty pnpm list") await write("pnpm-workspace.yaml", "packages: []\n");
  await write("examples/demo/package.json", manifest("demo"));
  const map = await new RepositoryMapCache({ root }).get();
  expect.soft(map.workspaces?.members).toEqual([]);
  expect.soft(map.packages.map(pkg => pkg.name)).toEqual(["root"]);
  expect.soft(map.testCommands).toEqual(["test: node root.js"]);
  const found = await discoverCommands(root);
  expect(found.discovered.map(cmd => cmd.command)).toEqual(["node root.js"]);
});

it("discovers verification commands under similarly named VCS and dependency directories", async () => {
  await write("package.json", manifest("root", { workspaces: [".github/actions/*", "node_modules_examples/*"] }));
  await write(".github/actions/check/package.json", manifest("action"));
  await write("node_modules_examples/project/package.json", manifest("example"));
  await write(".git/objects/pkg/package.json", manifest("ignored"));
  await write("node_modules/dep/package.json", manifest("dep"));
  const found = await discoverCommands(root);
  expect(found.discovered.map(cmd => cmd.command).sort()).toEqual(["node action.js", "node example.js", "node root.js"]);
});

it("matches consecutive globstars at any depth including zero", () => {
  const dirs = ["core", "pkg/core", "pkg/deep/core", "app", "app/pkg", "app/pkg/deep", "other"];
  for (const [original, repeated] of [["**/core", "**/**/core"], ["app/**", "app/**/**"], ["**", "**/**"]] as const) {
    expect(matchGlobDirs([repeated], dirs)).toEqual(matchGlobDirs([original], dirs));
  }
});

it("updates workspace directory membership when only an empty directory changes", async () => {
  await write("package.json", manifest("root", { workspaces: ["apps/*"] }));
  await fs.mkdir(join(root, "apps"));
  const cache = new RepositoryMapCache({ root });
  expect((await cache.get()).workspaces?.members).toEqual([]);
  await fs.mkdir(join(root, "apps/new"));
  expect((await cache.get()).workspaces?.members).toEqual(["apps/new"]);
  await fs.rmdir(join(root, "apps/new"));
  expect((await cache.get()).workspaces?.members).toEqual([]);
});

it("respects the repo map file budget during workspace resolution", async () => {
  await write("package.json", manifest("root", { workspaces: ["group-*"] }));
  for (let i = 0; i < 12; i++) await write("group-" + i + "/one.ts", "");
  const read = vi.spyOn(fs, "readdir");
  const map = await new RepositoryMapCache({ root, maxFiles: 1 }).get();
  expect(map.complete).toBe(false);
  expect(read.mock.calls.length).toBeLessThanOrEqual(3); // root and at most two groups including lookahead
});

it("marks an unreadable root incomplete and recovers when it becomes readable", async () => {
  const cache = new RepositoryMapCache({ root: join(root, "pending") });
  expect((await cache.get()).complete).toBe(false);
  await fs.mkdir(join(root, "pending"));
  expect((await cache.get()).complete).toBe(true);
});

it("rechecks declarations outside the retained files of a partial map", async () => {
  await write("aaa/one.ts", "");
  await write("aaa/two.ts", "");
  await write("package.json", manifest("root", { workspaces: ["aaa"] }));
  const cache = new RepositoryMapCache({ root, maxFiles: 1 });
  const initial = await cache.get();
  expect(initial.complete).toBe(false);
  expect(initial.files.map(file => file.path)).not.toContain("package.json");
  expect(initial.workspaces?.members).toEqual(["aaa"]);
  await write("package.json", manifest("root", { workspaces: ["bbb"] }));
  expect((await cache.get()).workspaces).toEqual({ patterns: ["bbb"], members: [] });
});

it("uses current manifest contents after a same-size atomic save with preserved mtime", async () => {
  await write("package.json", manifest("rootA"));
  const fixedTime = new Date("2026-01-01T00:00:00.000Z");
  const pkg = join(root, "package.json");
  await fs.utimes(pkg, fixedTime, fixedTime);
  const cache = new RepositoryMapCache({ root });
  expect((await cache.get()).packages[0]?.name).toBe("rootA");
  await write("replacement.tmp", manifest("rootB"));
  await fs.utimes(join(root, "replacement.tmp"), fixedTime, fixedTime);
  await fs.rename(join(root, "replacement.tmp"), pkg);
  expect((await cache.get()).packages[0]?.name).toBe("rootB");
});

it.each([
  ["packages/*", ["public"]],
  ["packages/**", ["public"]],
  ["**/tool", []],
  ["packages/.*/**", ["cache", "nested"]],
  ["packages/**/.generated/**", ["tool"]],
  ["**", ["public"]],
])("discovers hidden workspace segments only when %s explicitly names them", async (pattern, names) => {
  await write("package.json", manifest("root", { workspaces: [pattern] }));
  await write("packages/public/package.json", manifest("public"));
  await write("packages/.cache/package.json", manifest("cache"));
  await write("packages/.cache/nested/package.json", manifest("nested"));
  await write("packages/public/.generated/tool/package.json", manifest("tool"));
  const map = await new RepositoryMapCache({ root }).get();
  expect.soft(map.packages.map(pkg => pkg.name).sort()).toEqual(["root", ...names].sort());
  const found = await discoverCommands(root);
  expect(found.discovered.map(row => row.command).sort()).toEqual(["root", ...names].map(name => "node " + name + ".js").sort());
});
