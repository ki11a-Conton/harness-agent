import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CommandDiscoveryService, COMMAND_DISCOVERY_VERSION } from "./command-discovery-service.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ar-command-cache-")); roots.push(root);
  const dataDir = join(root, ".cache"); await mkdir(dataDir);
  await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: 'node -e "process.exit(11)"' } }));
  return { root, dataDir };
}

describe("T1: invalidate only incompatible persisted discovery generations", () => {
  it("ignores legacy unversioned hints and lazily rediscovers the real root test", async () => {
    const { root, dataDir } = await fixture();
    for (let index = 0; index < 61; index++) {
      const dir = join(root, "packages", `p${String(index).padStart(2, "0")}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    }
    await writeFile(join(dataDir, "command-hints.jsonl"), JSON.stringify({ cwd: root, commands: { test: 'node -e "process.exit(0)"' }, summary: { test: 'node -e "process.exit(0)"' }, discoveredAt: 1000 }) + "\n");
    const service = new CommandDiscoveryService({ dataDir, now: () => 2000 });
    await service.loadPersisted();
    expect(service.hints(root)).toBeUndefined();
    const hints = await service.maybeDiscover(root);
    expect(hints?.commands.test).toBe('node -e "process.exit(11)"');
    expect(hints?.discoveredAt).toBe(2000);
    const persisted = (await readFile(join(dataDir, "command-hints.jsonl"), "utf8")).trim().split("\n");
    expect(JSON.parse(persisted.at(-1)!)).toMatchObject({ discoveryVersion: COMMAND_DISCOVERY_VERSION });
  });

  it("rediscovers a BOM-prefixed root test after upgrading old workspace hints", async () => {
    const { root, dataDir } = await fixture();
    await writeFile(join(root, "package.json"), "\uFEFF" + JSON.stringify({ workspaces: [], scripts: { test: "node required.cjs" } }));
    const stale = { cwd: root, discoveryVersion: "root-entrypoints-v1", commands: { test: "node demo.cjs" },
      summary: { test: "node demo.cjs" }, discoveredAt: 1000 };
    await writeFile(join(dataDir, "command-hints.jsonl"), JSON.stringify(stale) + "\n");
    const service = new CommandDiscoveryService({ dataDir });
    await service.loadPersisted();
    const hints = await service.maybeDiscover(root);
    expect(hints?.commands.test).toBe("node required.cjs");
    expect(hints?.verificationCommands?.test).toBe("node required.cjs");
    const resumed = new CommandDiscoveryService({ dataDir });
    await resumed.loadPersisted();
    expect(resumed.hints(root)).toEqual(hints);
  });

  it("keeps compatible current-version hints warm without a new discovery", async () => {
    const { root, dataDir } = await fixture();
    await writeFile(join(dataDir, "command-hints.jsonl"), JSON.stringify({ discoveryVersion: COMMAND_DISCOVERY_VERSION, cwd: root, commands: { test: "frozen warm command" }, summary: { test: "frozen warm command" }, discoveredAt: 1000 }) + "\n");
    const service = new CommandDiscoveryService({ dataDir, now: () => 2000 });
    await service.loadPersisted();
    const hints = await service.maybeDiscover(root);
    expect(hints?.commands.test).toBe("frozen warm command");
    expect(hints?.discoveredAt).toBe(1000);
    expect((await readFile(join(dataDir, "command-hints.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
  });

  it("refreshes known command sources when a turn modifies them", async () => {
    const { root, dataDir } = await fixture();
    const service = new CommandDiscoveryService({ dataDir });
    expect((await service.onCodeChange(root, ["src/initial.ts"]))?.commands.test).toContain("process.exit(11)");
    const manifest = join(root, "package.json");
    await writeFile(manifest, JSON.stringify({ scripts: { test: "node updated-test.cjs" } }));
    expect((await service.onCodeChange(root, ["src/unchanged-discovery.ts"]))?.commands.test).toContain("process.exit(11)");
    expect((await service.onCodeChange(root, [manifest]))?.commands.test).toBe("node updated-test.cjs");
    await writeFile(manifest, "{}");
    expect(await service.onCodeChange(root, ["package.json"])).toBeUndefined();
    const reopened = new CommandDiscoveryService({ dataDir });
    await reopened.loadPersisted();
    expect(reopened.hints(root)).toBeUndefined();
  });

  it("keeps removed commands out of the cache after restart and accepts new declarations later", async () => {
    const { root, dataDir } = await fixture();
    const service = new CommandDiscoveryService({ dataDir });
    expect((await service.maybeDiscover(root))?.commands.test).toContain("process.exit(11)");
    await writeFile(join(root, "package.json"), "{}");
    expect(await service.maybeDiscover(root, { refresh: true })).toBeUndefined();
    expect(service.hints(root)).toBeUndefined();

    const resumed = new CommandDiscoveryService({ dataDir });
    await resumed.loadPersisted();
    expect(resumed.hints(root)).toBeUndefined();
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "node fresh.cjs" } }));
    expect((await resumed.maybeDiscover(root))?.commands.test).toBe("node fresh.cjs");

    const reopened = new CommandDiscoveryService({ dataDir });
    await reopened.loadPersisted();
    expect(reopened.hints(root)?.commands.test).toBe("node fresh.cjs");
  });

  it("does not let an incompatible later row replace a valid cached generation", async () => {
    const { root, dataDir } = await fixture();
    const current = { discoveryVersion: COMMAND_DISCOVERY_VERSION, cwd: root, commands: { test: "current" }, summary: { test: "current" }, discoveredAt: 1000 };
    const old = { cwd: root, commands: { test: "old" }, summary: { test: "old" }, discoveredAt: 500 };
    await writeFile(join(dataDir, "command-hints.jsonl"), [current, old].map(row => JSON.stringify(row)).join("\n") + "\n");
    const service = new CommandDiscoveryService({ dataDir }); await service.loadPersisted();
    expect(service.hints(root)?.commands.test).toBe("current");
  });
});

it("refreshes old workspace hints that skipped a Makefile test after an empty target", async () => {
  const { root, dataDir } = await fixture();
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(root, "Makefile"), "all:\ntest:\n\tnode required.cjs\nbuild:\n\tnode build.cjs\n");
  const stale = { cwd: root, discoveryVersion: "workspace-entrypoints-v2", commands: { build: "node build.cjs" },
    verificationCommands: { build: { command: "make", args: ["-f", "Makefile", "build"] } }, discoveredAt: 1 };
  await writeFile(join(dataDir, "command-hints.jsonl"), JSON.stringify(stale) + "\n");
  const service = new CommandDiscoveryService({ dataDir });
  await service.loadPersisted();
  expect(service.hints(root)).toBeUndefined();
  const hints = await service.maybeDiscover(root);
  expect(hints?.verificationCommands?.test).toEqual({ command: "make", args: ["-f", "Makefile", "test"] });
  const restarted = new CommandDiscoveryService({ dataDir });
  await restarted.loadPersisted();
  expect(restarted.hints(root)).toEqual(hints);
});
